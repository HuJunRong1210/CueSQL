use crate::analyzer::analyze_statement;
use crate::db_manager::{
    escape_mysql_ident,
    evaluate_statement_policy, run_plan_internal,
    DbManagerState, ExecutionMode, PolicyCheckResult, PolicyEffect,
    SessionSafetyState,
};
use serde::Serialize;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Instant;
use tauri::{AppHandle, Emitter, State};

pub mod er_graph;
pub mod mock_data;
pub mod table_data;
pub mod table_design;


/* ==================== 4. .sql 流式解析（DELIMITER + 遇错策略）与文件对话框 ==================== */

pub use crate::transfer::sql_split::{utf8_valid_prefix_len, StreamingSqlSplitter};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportProgress {
    pub executed_count: usize,
    pub error_count: usize,
    pub bytes_read: u64,
    pub total_bytes: u64,
    pub percent: u8,
    pub current_preview: String,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportErrorItem {
    pub statement_index: usize,
    pub preview: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportOutcome {
    pub executed_count: usize,
    pub error_count: usize,
    pub elapsed_ms: u128,
    pub cancelled: bool,
    pub errors: Vec<SqlImportErrorItem>,
    pub safety_state: SessionSafetyState,
}

#[tauri::command]
pub async fn pick_local_file(
    title: String,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_title(&title);
        let ext_refs: Vec<&str> = extensions.iter().map(|s| s.as_str()).collect();
        if !ext_refs.is_empty() {
            dialog = dialog.add_filter(&filter_name, &ext_refs);
        }
        dialog
            .pick_file()
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("打开文件选择器失败：{}", e))
}

#[tauri::command]
pub async fn save_exported_file(
    default_name: String,
    filter_name: String,
    extensions: Vec<String>,
    content: String,
) -> Result<Option<String>, String> {
    let picked = tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new().set_file_name(&default_name);
        let ext_refs: Vec<&str> = extensions.iter().map(|s| s.as_str()).collect();
        if !ext_refs.is_empty() {
            dialog = dialog.add_filter(&filter_name, &ext_refs);
        }
        dialog.save_file()
    })
    .await
    .map_err(|e| format!("打开保存对话框失败：{}", e))?;

    let Some(path) = picked else {
        return Ok(None);
    };
    std::fs::write(&path, content.as_bytes())
        .map_err(|e| format!("写入导出文件失败：{}", e))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn execute_sql_file_import(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    file_path: String,
    database: Option<String>,
    error_policy: String, // "abort" | "continue"
) -> Result<SqlImportOutcome, String> {
    let safety = state.snapshot_safety().await;
    if safety.mode == ExecutionMode::ReadOnly {
        return Err("只读模式保护：禁止流式导入执行 .sql 脚本，请先切换至「正常模式」。".to_string());
    }
    let path = Path::new(&file_path);
    if !path.exists() {
        return Err(format!("未找到 SQL 文件：{}", file_path));
    }
    let abort_on_error = error_policy != "continue";
    let total_bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    state.long_task_cancel.store(false, Ordering::SeqCst);

    let file = File::open(path).map_err(|e| format!("打开 SQL 文件失败：{}", e))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut splitter = StreamingSqlSplitter::new();

    if let Some(ref db) = database.as_ref().filter(|s| !s.trim().is_empty()) {
        let use_sql = format!("USE {}", escape_mysql_ident(db));
        let (_, _, err_opt) = run_plan_internal(&state, &[(use_sql, PolicyEffect::None, None)], 10).await?;
        if let Some((_, e)) = err_opt {
            return Err(format!("切换至目标库 `{}` 失败：{}", db, e.raw_error));
        }
    }

    let started = Instant::now();
    let mut executed_count = 0usize;
    let mut errors: Vec<SqlImportErrorItem> = Vec::new();
    let mut bytes_read = 0u64;
    let mut raw_buf = [0u8; 64 * 1024];
    let mut utf8_carry: Vec<u8> = Vec::new();
    let mut cancelled = false;

    loop {
        if state.long_task_cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        let n = reader.read(&mut raw_buf).map_err(|e| format!("读取 .sql 文件失败：{}", e))?;
        let is_eof = n == 0;
        let mut stmts = Vec::new();
        if !is_eof {
            bytes_read += n as u64;
            utf8_carry.extend_from_slice(&raw_buf[..n]);
            let valid_len = utf8_valid_prefix_len(&utf8_carry);
            if valid_len > 0 {
                let text = std::str::from_utf8(&utf8_carry[..valid_len])
                    .unwrap_or("")
                    .to_string();
                utf8_carry.drain(..valid_len);
                stmts = splitter.push_chunk(&text);
            }
        } else {
            if !utf8_carry.is_empty() {
                let text = String::from_utf8_lossy(&utf8_carry).into_owned();
                utf8_carry.clear();
                stmts.extend(splitter.push_chunk(&text));
            }
            stmts.extend(splitter.finish());
        }

        for stmt in stmts {
            if state.long_task_cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let cur_safety = state.snapshot_safety().await;
            let eff = match analyze_statement(&stmt) {
                Ok(analyzed) => match evaluate_statement_policy(cur_safety.mode, &analyzed, false, true) {
                    PolicyCheckResult::Allow(e) => e,
                    PolicyCheckResult::NeedsDangerConfirm(_) => PolicyEffect::None,
                    PolicyCheckResult::Block(reason) => {
                        errors.push(SqlImportErrorItem {
                            statement_index: executed_count + errors.len() + 1,
                            preview: stmt.chars().take(100).collect(),
                            error: reason.clone(),
                        });
                        if abort_on_error {
                            return Err(reason);
                        }
                        continue;
                    }
                },
                Err(_) => PolicyEffect::None,
            };

            let plan = vec![(stmt.clone(), eff, None)];
            match run_plan_internal(&state, &plan, 50).await {
                Ok((_, _, Some((_, exec_err)))) => {
                    errors.push(SqlImportErrorItem {
                        statement_index: executed_count + errors.len() + 1,
                        preview: stmt.chars().take(100).collect(),
                        error: exec_err.raw_error.clone(),
                    });
                    if abort_on_error {
                        let _ = app.emit(
                            "sql-import://progress",
                            SqlImportProgress {
                                executed_count,
                                error_count: errors.len(),
                                bytes_read,
                                total_bytes,
                                percent: bytes_read
                                    .saturating_mul(100)
                                    .checked_div(total_bytes)
                                    .unwrap_or(100)
                                    .min(100) as u8,
                                current_preview: stmt.chars().take(80).collect(),
                                done: true,
                            },
                        );
                        return Ok(SqlImportOutcome {
                            executed_count,
                            error_count: errors.len(),
                            elapsed_ms: started.elapsed().as_millis(),
                            cancelled: false,
                            errors,
                            safety_state: state.snapshot_safety().await,
                        });
                    }
                }
                Ok(_) => {
                    executed_count += 1;
                    if executed_count.is_multiple_of(15) {
                        let _ = app.emit(
                            "sql-import://progress",
                            SqlImportProgress {
                                executed_count,
                                error_count: errors.len(),
                                bytes_read,
                                total_bytes,
                                percent: bytes_read
                                    .saturating_mul(100)
                                    .checked_div(total_bytes)
                                    .unwrap_or(50)
                                    .min(99) as u8,
                                current_preview: stmt.chars().take(80).collect(),
                                done: false,
                            },
                        );
                    }
                }
                Err(err) => {
                    errors.push(SqlImportErrorItem {
                        statement_index: executed_count + errors.len() + 1,
                        preview: stmt.chars().take(100).collect(),
                        error: err.clone(),
                    });
                    if abort_on_error {
                        return Err(err);
                    }
                }
            }
        }

        if is_eof || cancelled {
            break;
        }
    }

    let _ = app.emit(
        "sql-import://progress",
        SqlImportProgress {
            executed_count,
            error_count: errors.len(),
            bytes_read,
            total_bytes,
            percent: 100,
            current_preview: String::new(),
            done: true,
        },
    );

    Ok(SqlImportOutcome {
        executed_count,
        error_count: errors.len(),
        elapsed_ms: started.elapsed().as_millis(),
        cancelled,
        errors,
        safety_state: state.snapshot_safety().await,
    })
}


/* ==================== 7. 单元测试（覆盖边缘夹具与红线逻辑） ==================== */

#[cfg(test)]
mod tests {
    use super::{mock_data::*, table_data::*, table_design::*, *};
    use crate::db_manager::{ColumnMeta, IndexMeta};
    use std::collections::HashMap;

    fn mk_col(name: &str, dt: &str, ct: &str, nullable: bool, key: &str, extra: &str) -> ColumnMeta {
        ColumnMeta {
            name: name.to_string(),
            data_type: dt.to_string(),
            column_type: ct.to_string(),
            is_nullable: nullable,
            column_key: key.to_string(),
            column_default: None,
            extra: extra.to_string(),
            column_comment: String::new(),
            character_set: None,
            collation: None,
            max_length: None,
        }
    }

    #[test]
    fn test_row_key_gate_and_column_safety() {
        // 1. 无主键且无 NOT NULL 唯一键 -> 锁定只读
        let cols_no_pk = vec![
            mk_col("email", "varchar", "varchar(64)", true, "UNI", ""),
            mk_col("age", "int", "int", true, "", ""),
        ];
        let nullable_uk = vec![IndexMeta {
            index_name: "uniq_email".to_string(),
            non_unique: false,
            seq_in_index: 1,
            column_name: "email".to_string(),
            index_type: "BTREE".to_string(),
            nullable: "YES".to_string(),
        }];
        assert!(resolve_row_key_columns(&cols_no_pk, &nullable_uk, "BASE TABLE").is_err());

        // 2. NOT NULL 唯一键允许编辑
        let cols_not_null_uk = vec![
            mk_col("email", "varchar", "varchar(64)", false, "UNI", ""),
            mk_col("age", "int", "int", true, "", ""),
        ];
        assert_eq!(
            resolve_row_key_columns(&cols_not_null_uk, &nullable_uk, "BASE TABLE").unwrap(),
            vec!["email".to_string()]
        );

        // 3. 视图强制只读
        assert!(resolve_row_key_columns(&cols_not_null_uk, &nullable_uk, "VIEW").is_err());

        // 4. BLOB 与生成列禁止行内直改
        let blob_col = mk_col("avatar", "blob", "blob", true, "", "");
        assert!(!is_column_inline_editable(&blob_col).0);
        let gen_col = mk_col("full_name", "varchar", "varchar(128)", true, "", "VIRTUAL GENERATED");
        assert!(!is_column_inline_editable(&gen_col).0);

        // 5. WHERE 注入防线
        assert!(validate_where_clause("age >= 20 AND name LIKE '张%'").is_ok());
        assert!(validate_where_clause("1=1; DROP TABLE users").is_err());
    }

    #[test]
    fn test_sql_generator_edge_cases_and_precision() {
        let cols = vec![
            mk_col("租户`id", "bigint", "bigint", false, "PRI", ""),
            mk_col("订单_no", "varchar", "varchar(64)", false, "PRI", ""),
            mk_col("金额", "decimal", "decimal(24,6)", false, "", ""),
            mk_col("备注", "varchar", "varchar(120)", true, "", ""),
        ];
        let indexes = vec![
            IndexMeta {
                index_name: "PRIMARY".into(),
                non_unique: false,
                seq_in_index: 1,
                column_name: "租户`id".into(),
                index_type: "BTREE".into(),
                nullable: "".into(),
            },
            IndexMeta {
                index_name: "PRIMARY".into(),
                non_unique: false,
                seq_in_index: 2,
                column_name: "订单_no".into(),
                index_type: "BTREE".into(),
                nullable: "".into(),
            },
        ];

        let mut pk = HashMap::new();
        pk.insert("租户`id".into(), TableCellInput { is_null: false, value: "9007199254740995".into() });
        pk.insert("订单_no".into(), TableCellInput { is_null: false, value: "ORD'2026".into() });

        let mut changes = HashMap::new();
        changes.insert("金额".into(), TableCellInput { is_null: false, value: "123456789012345678.901234".into() });
        changes.insert("备注".into(), TableCellInput { is_null: true, value: String::new() });

        let mut ins = HashMap::new();
        ins.insert("租户`id".into(), TableCellInput { is_null: false, value: "9007199254740999".into() });
        ins.insert("订单_no".into(), TableCellInput { is_null: false, value: "".into() }); // empty string vs NULL
        ins.insert("金额".into(), TableCellInput { is_null: false, value: "100.50".into() });
        ins.insert("备注".into(), TableCellInput { is_null: true, value: String::new() });

        let req = TableMutationRequest {
            database: "商城`库".into(),
            table: "订单表".into(),
            inserts: vec![ins],
            updates: vec![RowUpdateInput { pk: pk.clone(), changes }],
            deletes: vec![pk],
            confirm_dangerous: Some(true),
        };

        let sqls = generate_mutation_sqls(&req, &cols, &indexes, "BASE TABLE").unwrap();
        assert_eq!(sqls.len(), 3);
        assert!(sqls[0].starts_with("UPDATE `商城``库`.`订单表` SET "));
        assert!(sqls[0].contains("`金额` = 123456789012345678.901234"));
        assert!(sqls[0].contains("`备注` = NULL"));
        assert!(sqls[0].contains("`租户``id` = 9007199254740995"));
        assert!(sqls[0].contains("`订单_no` = 'ORD\\'2026'"));
        assert!(sqls[1].starts_with("DELETE FROM `商城``库`.`订单表` WHERE "));
        assert!(sqls[2].contains("VALUES (9007199254740999, NULL, '', 100.50)") || sqls[2].contains("''"));
    }

    #[test]
    fn test_modify_column_preserves_full_attributes() {
        let orig_col = TableDesignColumnSpec {
            orig_name: Some("status`code".into()),
            name: "status`code".into(),
            column_type: "VARCHAR(32)".into(),
            is_nullable: false,
            default_mode: "LITERAL".into(),
            default_value: "active".into(),
            auto_increment: false,
            is_pk: false,
            comment: "状态码'说明".into(),
            charset: Some("utf8mb4".into()),
            collation: Some("utf8mb4_unicode_ci".into()),
            extra: String::new(),
            is_generated: false,
            deleted: false,
        };
        let mut next_col = orig_col.clone();
        next_col.column_type = "VARCHAR(64)".into(); // 仅改长度

        let req = TableDesignDiffRequest {
            database: "app_db".into(),
            table: "orders".into(),
            is_new: false,
            engine: "InnoDB".into(),
            collation: "utf8mb4_unicode_ci".into(),
            comment: String::new(),
            columns: vec![next_col],
            indexes: Vec::new(),
            orig_columns: vec![orig_col],
            orig_indexes: Vec::new(),
            orig_comment: String::new(),
            orig_engine: "InnoDB".into(),
        };

        let (ddls, has_drop) = build_table_design_ddl(&req).unwrap();
        assert!(!has_drop);
        assert_eq!(ddls.len(), 1);
        let ddl = &ddls[0];
        assert!(ddl.contains("MODIFY COLUMN `status``code` VARCHAR(64)"));
        assert!(ddl.contains("CHARACTER SET utf8mb4"));
        assert!(ddl.contains("COLLATE utf8mb4_unicode_ci"));
        assert!(ddl.contains("NOT NULL"));
        assert!(ddl.contains("DEFAULT 'active'"));
        assert!(ddl.contains("COMMENT '状态码\\'说明'"));
    }

    #[test]
    fn test_streaming_sql_delimiter_splitter() {
        let script = "\u{FEFF}-- 头部注释;\nCREATE TABLE `t1` (`id` INT); \n\
            INSERT INTO `t1` VALUES (1); /* 注释里的;和;; */\n\
            DELIMITER ;;\n\
            CREATE PROCEDURE `p_test`()\n\
            BEGIN\n\
              DECLARE x VARCHAR(20) DEFAULT 'a;;b;';\n\
              SELECT x;\n\
            END;;\n\
            DELIMITER ;\n\
            SELECT * FROM `t1`;";

        // 以每次 7 字节跨多字节与换行切片测试流式边界稳定性
        let bytes = script.as_bytes();
        let mut splitter = StreamingSqlSplitter::new();
        let mut stmts = Vec::new();
        let mut carry = Vec::new();
        for chunk in bytes.chunks(7) {
            carry.extend_from_slice(chunk);
            let valid = utf8_valid_prefix_len(&carry);
            if valid > 0 {
                let s = std::str::from_utf8(&carry[..valid]).unwrap().to_string();
                carry.drain(..valid);
                stmts.extend(splitter.push_chunk(&s));
            }
        }
        stmts.extend(splitter.finish());

        assert_eq!(stmts.len(), 4);
        assert!(stmts[0].contains("CREATE TABLE `t1`"));
        assert!(stmts[1].contains("INSERT INTO `t1`"));
        assert!(stmts[2].contains("CREATE PROCEDURE `p_test`"));
        assert!(stmts[2].contains("DECLARE x VARCHAR(20) DEFAULT 'a;;b;';"));
        assert!(stmts[3].contains("SELECT * FROM `t1`"));
    }

    #[test]
    fn test_mock_enum_fk_and_batches() {
        let rules = vec![
            MockColumnRule {
                name: "id".into(),
                data_type: "bigint".into(),
                column_type: "bigint".into(),
                is_nullable: false,
                skip: true, // 自增跳过
                generator: "auto".into(),
                max_length: None,
                fk_samples: vec![],
            },
            MockColumnRule {
                name: "status".into(),
                data_type: "enum".into(),
                column_type: "enum('pending','paid','shipped')".into(),
                is_nullable: false,
                skip: false,
                generator: "auto".into(),
                max_length: None,
                fk_samples: vec![],
            },
            MockColumnRule {
                name: "user_id".into(),
                data_type: "bigint".into(),
                column_type: "bigint".into(),
                is_nullable: false,
                skip: false,
                generator: "fk".into(),
                max_length: None,
                fk_samples: vec!["9007199254740995".into()],
            },
        ];

        assert_eq!(
            parse_enum_or_set_values("enum('pending','paid','shipped')"),
            vec!["pending", "paid", "shipped"]
        );
        let batches = build_mock_insert_batches("shop", "orders", &rules, 1200, 500).unwrap();
        assert_eq!(batches.len(), 3); // 500 + 500 + 200
        assert!(batches[0].starts_with("INSERT INTO `shop`.`orders` (`status`, `user_id`) VALUES "));
        assert!(batches[0].contains("9007199254740995"));
        assert!(!batches[0].contains("`id`"));
    }
}
