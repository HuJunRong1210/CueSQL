use crate::db_manager::{
    convert_mysql_value, escape_mysql_ident, fetch_table_structure_on_conn, run_plan_internal, ColumnMeta,
    DbManagerState, ExecutionMode, PolicyEffect,
    SessionSafetyState,
};
use mysql_async::prelude::Queryable;
use mysql_async::{Conn, Value};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;
use std::time::Instant;
use tauri::{AppHandle, Emitter, State};

use super::table_data::{
    escape_mysql_string_literal, is_numeric_mysql_type, is_strict_sql_number,
};

/* ==================== 5. Mock Data 生成器 ==================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockForeignKeySample {
    pub constraint_name: String,
    pub column_name: String,
    pub referenced_table_schema: String,
    pub referenced_table_name: String,
    pub referenced_column_name: String,
    pub sample_values: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockTableContext {
    pub database: String,
    pub table: String,
    pub columns: Vec<ColumnMeta>,
    pub fk_samples: Vec<MockForeignKeySample>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockColumnRule {
    pub name: String,
    pub data_type: String,
    pub column_type: String,
    pub is_nullable: bool,
    pub skip: bool,
    pub generator: String, // "auto" | "fk" | "enum" | "name" | "email" | "phone" | "int" | "decimal" | "date" | "datetime" | "text" | "null"
    pub max_length: Option<u64>,
    #[serde(default)]
    pub fk_samples: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockDataRequest {
    pub database: String,
    pub table: String,
    pub row_count: usize,
    pub batch_size: Option<usize>,
    pub rules: Vec<MockColumnRule>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockProgressEvent {
    pub inserted_rows: usize,
    pub total_rows: usize,
    pub percent: u8,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockDataOutcome {
    pub inserted_rows: usize,
    pub elapsed_ms: u128,
    pub cancelled: bool,
    pub safety_state: SessionSafetyState,
}

pub fn parse_enum_or_set_values(column_type: &str) -> Vec<String> {
    let lower = column_type.trim().to_ascii_lowercase();
    if !lower.starts_with("enum(") && !lower.starts_with("set(") {
        return Vec::new();
    }
    let Some(open_pos) = column_type.find('(') else {
        return Vec::new();
    };
    let Some(close_pos) = column_type.rfind(')') else {
        return Vec::new();
    };
    if close_pos <= open_pos + 1 {
        return Vec::new();
    }
    let inner = &column_type[open_pos + 1..close_pos];
    let mut vals = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if !in_quote {
            if c == '\'' {
                in_quote = true;
                cur.clear();
            }
        } else if c == '\\' {
            if let Some(next_c) = chars.next() {
                cur.push(next_c);
            }
        } else if c == '\'' {
            if chars.peek() == Some(&'\'') {
                chars.next();
                cur.push('\'');
            } else {
                in_quote = false;
                vals.push(cur.clone());
            }
        } else {
            cur.push(c);
        }
    }
    vals
}

pub fn generate_mock_cell_sql<R: Rng>(rule: &MockColumnRule, rng: &mut R, row_seq: usize) -> String {
    if !rule.fk_samples.is_empty() && (rule.generator == "auto" || rule.generator == "fk") {
        let pick = &rule.fk_samples[rng.gen_range(0..rule.fk_samples.len())];
        if is_numeric_mysql_type(&rule.data_type) && is_strict_sql_number(pick) {
            return pick.clone();
        }
        return escape_mysql_string_literal(pick);
    }

    let enum_vals = parse_enum_or_set_values(&rule.column_type);
    if !enum_vals.is_empty() {
        let pick = &enum_vals[rng.gen_range(0..enum_vals.len())];
        return escape_mysql_string_literal(pick);
    }

    if rule.generator == "null" {
        return "NULL".to_string();
    }

    let lower_name = rule.name.to_ascii_lowercase();
    let dt = rule.data_type.trim().to_ascii_lowercase();
    let max_len = rule.max_length.unwrap_or(64).clamp(4, 255) as usize;

    let gen_kind = if rule.generator != "auto" {
        rule.generator.as_str()
    } else if dt == "date" {
        "date"
    } else if matches!(dt.as_str(), "datetime" | "timestamp") {
        "datetime"
    } else if dt == "time" {
        "time"
    } else if matches!(dt.as_str(), "decimal" | "numeric" | "float" | "double") {
        "decimal"
    } else if is_numeric_mysql_type(&dt) {
        if lower_name.contains("age") {
            "age"
        } else if lower_name.contains("status") || lower_name.contains("state") || dt == "tinyint" {
            "tinyint"
        } else {
            "int"
        }
    } else if dt == "json" {
        "json"
    } else if lower_name.contains("email") {
        "email"
    } else if lower_name.contains("phone") || lower_name.contains("mobile") || lower_name.contains("tel") {
        "phone"
    } else if lower_name.contains("name") || lower_name.contains("nick") || lower_name.contains("author") {
        "name"
    } else {
        "text"
    };

    match gen_kind {
        "tinyint" => rng.gen_range(0..=3).to_string(),
        "age" => rng.gen_range(18..=65).to_string(),
        "int" => rng.gen_range(1..=100_000).to_string(),
        "decimal" => format!("{}.{:02}", rng.gen_range(10..=9999), rng.gen_range(0..=99)),
        "date" => format!(
            "{:04}-{:02}-{:02}",
            rng.gen_range(2020..=2026),
            rng.gen_range(1..=12),
            rng.gen_range(1..=28)
        )
        .pipe_escape(),
        "datetime" => format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            rng.gen_range(2022..=2026),
            rng.gen_range(1..=12),
            rng.gen_range(1..=28),
            rng.gen_range(0..=23),
            rng.gen_range(0..=59),
            rng.gen_range(0..=59)
        )
        .pipe_escape(),
        "time" => format!(
            "{:02}:{:02}:{:02}",
            rng.gen_range(0..=23),
            rng.gen_range(0..=59),
            rng.gen_range(0..=59)
        )
        .pipe_escape(),
        "email" => {
            let s = format!("user_{}_{}@example.com", row_seq + 1, rng.gen_range(100..=999));
            escape_mysql_string_literal(&s.chars().take(max_len).collect::<String>())
        }
        "phone" => {
            let s = format!("138{:08}", rng.gen_range(10_000_000..=99_999_999));
            escape_mysql_string_literal(&s.chars().take(max_len).collect::<String>())
        }
        "name" => {
            const NAMES: &[&str] = &["林微", "张明远", "陈思琪", "王俊杰", "周子涵", "刘语嫣", "赵云舒", "吴晨曦"];
            let base = NAMES[rng.gen_range(0..NAMES.len())];
            let s = format!("{}_{}", base, rng.gen_range(10..=999));
            escape_mysql_string_literal(&s.chars().take(max_len).collect::<String>())
        }
        "json" => escape_mysql_string_literal(&format!("{{\"seq\":{},\"ok\":true}}", row_seq + 1)),
        _ => {
            let s = format!("mock_{}_{}", row_seq + 1, rng.gen_range(1000..=9999));
            escape_mysql_string_literal(&s.chars().take(max_len).collect::<String>())
        }
    }
}

trait PipeEscape {
    fn pipe_escape(self) -> String;
}
impl PipeEscape for String {
    fn pipe_escape(self) -> String {
        escape_mysql_string_literal(&self)
    }
}

pub fn build_mock_insert_batches(
    database: &str,
    table: &str,
    rules: &[MockColumnRule],
    total_rows: usize,
    batch_size: usize,
) -> Result<Vec<String>, String> {
    let active_rules: Vec<&MockColumnRule> = rules.iter().filter(|r| !r.skip).collect();
    if active_rules.is_empty() {
        return Err("至少需要保留 1 个非跳过字段用于生成测试数据".to_string());
    }
    let cols_sql = active_rules
        .iter()
        .map(|r| escape_mysql_ident(&r.name))
        .collect::<Vec<_>>()
        .join(", ");
    let prefix = format!(
        "INSERT INTO {}.{} ({}) VALUES ",
        escape_mysql_ident(database),
        escape_mysql_ident(table),
        cols_sql
    );

    let safe_batch = batch_size.clamp(50, 1000);
    let mut rng = rand::thread_rng();
    let mut batches = Vec::new();
    let mut seq = 0usize;

    while seq < total_rows {
        let take = (total_rows - seq).min(safe_batch);
        let mut tuple_strs = Vec::with_capacity(take);
        for _ in 0..take {
            let vals: Vec<String> = active_rules
                .iter()
                .map(|r| generate_mock_cell_sql(r, &mut rng, seq))
                .collect();
            tuple_strs.push(format!("({})", vals.join(", ")));
            seq += 1;
        }
        batches.push(format!("{}{}", prefix, tuple_strs.join(", ")));
    }
    Ok(batches)
}

#[tauri::command]
pub async fn fetch_mock_table_context(
    state: State<'_, DbManagerState>,
    database: String,
    table: String,
) -> Result<MockTableContext, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;
    let mut conn = Conn::new(meta.opts).await.map_err(|e| e.to_string())?;
    let structure = fetch_table_structure_on_conn(&mut conn, &database, &table).await?;

    let mut fk_samples = Vec::with_capacity(structure.foreign_keys.len());
    for fk in structure.foreign_keys {
        let sample_sql = format!(
            "SELECT DISTINCT {} FROM {}.{} WHERE {} IS NOT NULL LIMIT 200",
            escape_mysql_ident(&fk.referenced_column_name),
            escape_mysql_ident(&fk.referenced_table_schema),
            escape_mysql_ident(&fk.referenced_table_name),
            escape_mysql_ident(&fk.referenced_column_name)
        );
        let mut sample_values = Vec::new();
        if let Ok(mut res) = conn.query_iter(&sample_sql).await {
            let cols = res.columns_ref().to_vec();
            while let Ok(Some(mut row)) = res.next().await {
                if let Some(col) = cols.first() {
                    let v = row.take::<Value, usize>(0).unwrap_or(Value::NULL);
                    let cell = convert_mysql_value(v, col);
                    if cell.kind != "null" {
                        sample_values.push(cell.value);
                    }
                }
            }
            let _ = res.drop_result().await;
        }
        fk_samples.push(MockForeignKeySample {
            constraint_name: fk.constraint_name,
            column_name: fk.column_name,
            referenced_table_schema: fk.referenced_table_schema,
            referenced_table_name: fk.referenced_table_name,
            referenced_column_name: fk.referenced_column_name,
            sample_values,
        });
    }
    let _ = conn.disconnect().await;

    Ok(MockTableContext {
        database,
        table,
        columns: structure.columns,
        fk_samples,
    })
}

#[tauri::command]
pub async fn preview_mock_data_sql(req: MockDataRequest) -> Result<String, String> {
    let preview_count = req.row_count.clamp(1, 5);
    let batches = build_mock_insert_batches(&req.database, &req.table, &req.rules, preview_count, 5)?;
    Ok(batches
        .into_iter()
        .map(|s| format!("{};", s))
        .collect::<Vec<_>>()
        .join("\n"))
}

#[tauri::command]
pub async fn execute_mock_data_insert(
    app: AppHandle,
    state: State<'_, DbManagerState>,
    req: MockDataRequest,
) -> Result<MockDataOutcome, String> {
    let safety = state.snapshot_safety().await;
    if safety.mode == ExecutionMode::ReadOnly {
        return Err("只读模式保护：禁止插入模拟测试数据，请先切换至「正常」或「沙盒」模式。".to_string());
    }
    let total_rows = req.row_count.clamp(1, 100_000);
    let batch_size = req.batch_size.unwrap_or(500).clamp(500, 1000);
    let batches = build_mock_insert_batches(&req.database, &req.table, &req.rules, total_rows, batch_size)?;

    state.long_task_cancel.store(false, Ordering::SeqCst);
    let started = Instant::now();
    let mut inserted_rows = 0usize;
    let mut cancelled = false;

    for (idx, sql) in batches.iter().enumerate() {
        if state.long_task_cancel.load(Ordering::SeqCst) {
            cancelled = true;
            break;
        }
        let eff = if safety.mode == ExecutionMode::Sandbox {
            PolicyEffect::MarkDirty
        } else {
            PolicyEffect::None
        };
        let plan = vec![(sql.clone(), eff, None)];
        let (_, _, err_opt) = run_plan_internal(&state, &plan, 50).await?;
        if let Some((_, exec_err)) = err_opt {
            return Err(format!("写入第 {} 批测试数据失败：{}", idx + 1, exec_err.raw_error));
        }
        let this_batch = (total_rows - inserted_rows).min(batch_size);
        inserted_rows += this_batch;
        let _ = app.emit(
            "mock://progress",
            MockProgressEvent {
                inserted_rows,
                total_rows,
                percent: ((inserted_rows * 100) / total_rows).min(100) as u8,
                done: false,
            },
        );
    }

    let _ = app.emit(
        "mock://progress",
        MockProgressEvent {
            inserted_rows,
            total_rows,
            percent: 100,
            done: true,
        },
    );

    Ok(MockDataOutcome {
        inserted_rows,
        elapsed_ms: started.elapsed().as_millis(),
        cancelled,
        safety_state: state.snapshot_safety().await,
    })
}

