use serde::Serialize;
use sqlparser::ast::{
    Delete, Expr, ObjectName, Query, SetExpr, Statement, TableFactor, TableWithJoins, Value,
};
use sqlparser::dialect::MySqlDialect;
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Token, TokenWithLocation, Tokenizer};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StatementKind {
    ReadQuery,
    DmlWrite,
    IrreversibleDdl,
    TransactionBegin,
    TransactionCommit,
    TransactionRollback,
    SetAutocommit { enabled: bool },
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DangerousOp {
    pub kind: String,
    pub message: String,
}

#[derive(Debug, Clone)]
pub struct AnalyzedStatement {
    #[allow(dead_code)]
    pub raw_sql: String,
    pub kind: StatementKind,
    pub dangerous_ops: Vec<DangerousOp>,
    pub command_tag: String,
    pub referenced_tables: Vec<String>,
}

/// 将 1-based (line, column) 映射为原始 SQL 字符串中的字节偏移量
fn line_col_to_byte_offset(sql: &str, line: u64, column: u64) -> usize {
    let mut cur_line: u64 = 1;
    let mut line_start: usize = 0;

    for (idx, ch) in sql.char_indices() {
        if cur_line == line {
            break;
        }
        if ch == '\n' {
            cur_line += 1;
            line_start = idx + 1;
        }
    }

    if cur_line < line {
        return sql.len();
    }

    let mut cur_col: u64 = 1;
    for (rel_idx, ch) in sql[line_start..].char_indices() {
        if cur_col >= column {
            return line_start + rel_idx;
        }
        if ch == '\n' {
            return line_start + rel_idx;
        }
        cur_col += 1;
    }

    sql.len()
}

/// 使用 sqlparser Tokenizer 安全切分多条 SQL 语句（自动忽略引号与注释中的分号）
pub fn split_statements(sql: &str) -> Result<Vec<String>, String> {
    let dialect = MySqlDialect {};
    let tokens: Vec<TokenWithLocation> = Tokenizer::new(&dialect, sql)
        .tokenize_with_location()
        .map_err(|e| format!("SQL 词法切分失败（第 {} 行第 {} 列）：{}", e.location.line, e.location.column, e.message))?;

    let mut statements = Vec::new();
    let mut chunk_start: usize = 0;
    let mut has_meaningful_token = false;

    for tok in &tokens {
        match &tok.token {
            Token::SemiColon => {
                let semi_offset =
                    line_col_to_byte_offset(sql, tok.location.line, tok.location.column);
                if has_meaningful_token && semi_offset >= chunk_start {
                    let slice = sql[chunk_start..semi_offset].trim();
                    if !slice.is_empty() {
                        statements.push(slice.to_string());
                    }
                }
                chunk_start = (semi_offset + 1).min(sql.len());
                has_meaningful_token = false;
            }
            Token::Whitespace(_) | Token::EOF => {}
            _ => {
                has_meaningful_token = true;
            }
        }
    }

    if has_meaningful_token && chunk_start < sql.len() {
        let tail = sql[chunk_start..].trim();
        if !tail.is_empty() {
            statements.push(tail.to_string());
        }
    }

    Ok(statements)
}

/// 解析单条 SQL 的 AST 语义（类型、高危操作、引用表、命令标签）
pub fn analyze_statement(sql: &str) -> Result<AnalyzedStatement, String> {
    let dialect = MySqlDialect {};
    let mut stmts = Parser::parse_sql(&dialect, sql)
        .map_err(|e| format!("SQL 语法解析失败：{}", e))?;

    if stmts.is_empty() {
        return Err("未解析到有效 SQL 语句".to_string());
    }
    if stmts.len() > 1 {
        return Err("单条分析入口收到多条语句，请先通过 split_statements 切分".to_string());
    }

    let stmt = stmts.remove(0);
    let (kind, dangerous_ops, command_tag, referenced_tables) = classify_ast(&stmt);

    Ok(AnalyzedStatement {
        raw_sql: sql.trim().to_string(),
        kind,
        dangerous_ops,
        command_tag,
        referenced_tables,
    })
}

fn classify_ast(stmt: &Statement) -> (StatementKind, Vec<DangerousOp>, String, Vec<String>) {
    let mut dangerous = Vec::new();
    let mut tables = Vec::new();

    match stmt {
        Statement::Query(q) => {
            collect_tables_from_query(q, &mut tables);
            (StatementKind::ReadQuery, dangerous, "SELECT".to_string(), tables)
        }
        Statement::ShowTables { .. }
        | Statement::ShowColumns { .. }
        | Statement::ShowCreate { .. }
        | Statement::ShowDatabases { .. }
        | Statement::ShowSchemas { .. }
        | Statement::ShowStatus { .. }
        | Statement::ShowVariables { .. }
        | Statement::ShowCollation { .. }
        | Statement::ShowViews { .. }
        | Statement::ShowFunctions { .. }
        | Statement::ShowVariable { .. } => {
            (StatementKind::ReadQuery, dangerous, "SHOW".to_string(), tables)
        }
        Statement::ExplainTable { table_name, .. } => {
            tables.push(object_name_to_string(table_name));
            (StatementKind::ReadQuery, dangerous, "DESC".to_string(), tables)
        }
        Statement::Explain { statement, .. } => {
            let (_, _, _, inner_tables) = classify_ast(statement);
            tables.extend(inner_tables);
            (StatementKind::ReadQuery, dangerous, "EXPLAIN".to_string(), tables)
        }
        Statement::Use(_) => (StatementKind::ReadQuery, dangerous, "USE".to_string(), tables),
        Statement::SetNames { .. } | Statement::SetNamesDefault {} => {
            (StatementKind::ReadQuery, dangerous, "SET".to_string(), tables)
        }

        Statement::Insert(ins) => {
            tables.push(object_name_to_string(&ins.table_name));
            let tag = if ins.replace_into { "REPLACE" } else { "INSERT" };
            (StatementKind::DmlWrite, dangerous, tag.to_string(), tables)
        }
        Statement::Update {
            table, selection, ..
        } => {
            collect_tables_from_twj(table, &mut tables);
            if selection.is_none() {
                dangerous.push(DangerousOp {
                    kind: "UPDATE_NO_WHERE".to_string(),
                    message: "检测到无 WHERE 条件的 UPDATE 语句，将更新整张表的数据！".to_string(),
                });
            }
            (StatementKind::DmlWrite, dangerous, "UPDATE".to_string(), tables)
        }
        Statement::Delete(Delete {
            tables: del_tables,
            from,
            selection,
            ..
        }) => {
            for t in del_tables {
                tables.push(object_name_to_string(t));
            }
            match from {
                sqlparser::ast::FromTable::WithFromKeyword(twjs)
                | sqlparser::ast::FromTable::WithoutKeyword(twjs) => {
                    for twj in twjs {
                        collect_tables_from_twj(twj, &mut tables);
                    }
                }
            }
            if selection.is_none() {
                dangerous.push(DangerousOp {
                    kind: "DELETE_NO_WHERE".to_string(),
                    message: "检测到无 WHERE 条件的 DELETE 语句，将清空整张表的数据！".to_string(),
                });
            }
            (StatementKind::DmlWrite, dangerous, "DELETE".to_string(), tables)
        }
        Statement::Merge { table, .. } => {
            collect_tables_from_factor(table, &mut tables);
            (StatementKind::DmlWrite, dangerous, "MERGE".to_string(), tables)
        }

        Statement::Drop {
            object_type, names, ..
        } => {
            for n in names {
                tables.push(object_name_to_string(n));
            }
            dangerous.push(DangerousOp {
                kind: "DROP".to_string(),
                message: format!(
                    "检测到高危 DROP {} 操作（{}），执行后对象及数据将被永久删除！",
                    object_type,
                    tables.join(", ")
                ),
            });
            (StatementKind::IrreversibleDdl, dangerous, "DROP".to_string(), tables)
        }
        Statement::DropFunction { .. }
        | Statement::DropProcedure { .. }
        | Statement::DropTrigger { .. } => {
            dangerous.push(DangerousOp {
                kind: "DROP".to_string(),
                message: "检测到高危 DROP 操作，执行后对象将被永久删除！".to_string(),
            });
            (StatementKind::IrreversibleDdl, dangerous, "DROP".to_string(), tables)
        }
        Statement::Truncate { table_names, .. } => {
            for t in table_names {
                tables.push(object_name_to_string(&t.name));
            }
            dangerous.push(DangerousOp {
                kind: "TRUNCATE".to_string(),
                message: format!(
                    "检测到高危 TRUNCATE 操作（{}），将不可逆地清空整表数据并重置自增计数！",
                    tables.join(", ")
                ),
            });
            (StatementKind::IrreversibleDdl, dangerous, "TRUNCATE".to_string(), tables)
        }
        Statement::AlterTable { name, .. } => {
            tables.push(object_name_to_string(name));
            (StatementKind::IrreversibleDdl, dangerous, "ALTER".to_string(), tables)
        }
        Statement::AlterIndex { .. }
        | Statement::AlterView { .. }
        | Statement::AlterRole { .. }
        | Statement::CreateTable(_)
        | Statement::CreateIndex(_)
        | Statement::CreateView { .. }
        | Statement::CreateDatabase { .. }
        | Statement::CreateSchema { .. }
        | Statement::CreateFunction { .. }
        | Statement::CreateProcedure { .. }
        | Statement::CreateTrigger { .. } => {
            let tag = match stmt {
                Statement::AlterIndex { .. }
                | Statement::AlterView { .. }
                | Statement::AlterRole { .. } => "ALTER",
                _ => "CREATE",
            };
            (StatementKind::IrreversibleDdl, dangerous, tag.to_string(), tables)
        }

        Statement::StartTransaction { .. } => (
            StatementKind::TransactionBegin,
            dangerous,
            "BEGIN".to_string(),
            tables,
        ),
        Statement::Commit { .. } => (
            StatementKind::TransactionCommit,
            dangerous,
            "COMMIT".to_string(),
            tables,
        ),
        Statement::Rollback { .. } => (
            StatementKind::TransactionRollback,
            dangerous,
            "ROLLBACK".to_string(),
            tables,
        ),
        Statement::SetVariable {
            variables, value, ..
        } => {
            let var_names: Vec<String> = variables
                .iter()
                .map(|v| object_name_to_string(v).to_ascii_lowercase())
                .collect();
            if var_names
                .iter()
                .any(|v| v == "autocommit" || v.ends_with(".autocommit"))
            {
                let enabled = value.first().map(is_truthy_sql_expr).unwrap_or(true);
                return (
                    StatementKind::SetAutocommit { enabled },
                    dangerous,
                    "SET".to_string(),
                    tables,
                );
            }
            (StatementKind::Other, dangerous, "SET".to_string(), tables)
        }
        _ => (StatementKind::Other, dangerous, "SQL".to_string(), tables),
    }
}

fn is_truthy_sql_expr(expr: &Expr) -> bool {
    match expr {
        Expr::Value(Value::Number(n, _)) => n != "0",
        Expr::Value(Value::Boolean(b)) => *b,
        Expr::Value(Value::SingleQuotedString(s)) | Expr::Value(Value::DoubleQuotedString(s)) => {
            let u = s.trim().to_ascii_uppercase();
            u != "0" && u != "OFF" && u != "FALSE"
        }
        Expr::Identifier(ident) => {
            let u = ident.value.to_ascii_uppercase();
            u != "OFF" && u != "FALSE"
        }
        _ => true,
    }
}

fn object_name_to_string(name: &ObjectName) -> String {
    name.0
        .iter()
        .map(|i| i.value.clone())
        .collect::<Vec<_>>()
        .join(".")
}

fn collect_tables_from_query(q: &Query, out: &mut Vec<String>) {
    if let SetExpr::Select(sel) = q.body.as_ref() {
        for twj in &sel.from {
            collect_tables_from_twj(twj, out);
        }
    }
}

fn collect_tables_from_twj(twj: &TableWithJoins, out: &mut Vec<String>) {
    collect_tables_from_factor(&twj.relation, out);
    for join in &twj.joins {
        collect_tables_from_factor(&join.relation, out);
    }
}

fn collect_tables_from_factor(factor: &TableFactor, out: &mut Vec<String>) {
    if let TableFactor::Table { name, .. } = factor {
        out.push(object_name_to_string(name));
    }
}

/// 辅助函数：从原始 SQL 提取涉及的表名（用于 1054 语法错误无法完整 parse 时的分词兜底）
pub fn extract_table_hints_from_tokens(sql: &str) -> Vec<String> {
    let dialect = MySqlDialect {};
    let Ok(tokens) = Tokenizer::new(&dialect, sql).tokenize() else {
        return Vec::new();
    };
    let mut hints = Vec::new();
    let mut expect_table = false;
    let mut i = 0;
    while i < tokens.len() {
        match &tokens[i] {
            Token::Word(w) => {
                let upper = w.value.to_ascii_uppercase();
                if expect_table {
                    let mut name = w.value.clone();
                    if i + 2 < tokens.len() && matches!(tokens[i + 1], Token::Period) {
                        if let Token::Word(w2) = &tokens[i + 2] {
                            name = format!("{}.{}", w.value, w2.value);
                            i += 2;
                        }
                    }
                    hints.push(name);
                    expect_table = false;
                } else if matches!(
                    upper.as_str(),
                    "FROM" | "JOIN" | "UPDATE" | "INTO" | "TABLE"
                ) {
                    expect_table = true;
                }
            }
            Token::Whitespace(_) => {}
            _ => {
                expect_table = false;
            }
        }
        i += 1;
    }
    hints
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_split_statements_ignores_strings_and_comments() {
        let sql = r#"
            -- 注释里的分号 ; 不应切分
            SELECT '你好;世界' AS 中文列;
            /* 块注释中的 ; 也不应切分 */
            UPDATE users SET note = "a;b" WHERE id = 1;
            SELECT 1;
        "#;
        let parts = split_statements(sql).unwrap();
        assert_eq!(parts.len(), 3);
        assert!(parts[0].contains("'你好;世界'"));
        assert!(parts[0].contains("中文列"));
        assert!(parts[1].contains("\"a;b\""));
        assert_eq!(parts[2], "SELECT 1");
    }

    #[test]
    fn test_statement_classification_and_dangerous_ops() {
        let s1 = analyze_statement("SELECT id, name FROM students WHERE id = 1").unwrap();
        assert_eq!(s1.kind, StatementKind::ReadQuery);
        assert!(s1.dangerous_ops.is_empty());
        assert_eq!(s1.referenced_tables, vec!["students"]);

        let s2 = analyze_statement("SHOW CREATE TABLE students").unwrap();
        assert_eq!(s2.kind, StatementKind::ReadQuery);

        let s3 = analyze_statement("DESC students").unwrap();
        assert_eq!(s3.kind, StatementKind::ReadQuery);

        let s4 = analyze_statement("DELETE FROM students").unwrap();
        assert_eq!(s4.kind, StatementKind::DmlWrite);
        assert_eq!(s4.dangerous_ops.len(), 1);
        assert_eq!(s4.dangerous_ops[0].kind, "DELETE_NO_WHERE");

        let s5 = analyze_statement("DELETE FROM students WHERE id = 10").unwrap();
        assert_eq!(s5.kind, StatementKind::DmlWrite);
        assert!(s5.dangerous_ops.is_empty());

        let s6 = analyze_statement("UPDATE students SET score = 100").unwrap();
        assert_eq!(s6.kind, StatementKind::DmlWrite);
        assert_eq!(s6.dangerous_ops[0].kind, "UPDATE_NO_WHERE");

        let s7 = analyze_statement("DROP TABLE students").unwrap();
        assert_eq!(s7.kind, StatementKind::IrreversibleDdl);
        assert_eq!(s7.dangerous_ops[0].kind, "DROP");

        let s8 = analyze_statement("TRUNCATE TABLE students").unwrap();
        assert_eq!(s8.kind, StatementKind::IrreversibleDdl);
        assert_eq!(s8.dangerous_ops[0].kind, "TRUNCATE");

        let s9 = analyze_statement("BEGIN").unwrap();
        assert_eq!(s9.kind, StatementKind::TransactionBegin);

        let s10 = analyze_statement("START TRANSACTION").unwrap();
        assert_eq!(s10.kind, StatementKind::TransactionBegin);

        let s11 = analyze_statement("COMMIT").unwrap();
        assert_eq!(s11.kind, StatementKind::TransactionCommit);

        let s12 = analyze_statement("ROLLBACK").unwrap();
        assert_eq!(s12.kind, StatementKind::TransactionRollback);

        let s13 = analyze_statement("SET autocommit = 1").unwrap();
        assert_eq!(s13.kind, StatementKind::SetAutocommit { enabled: true });

        let s14 = analyze_statement("SET autocommit = 0").unwrap();
        assert_eq!(s14.kind, StatementKind::SetAutocommit { enabled: false });
    }
}
