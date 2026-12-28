use crate::paths::AppPaths;
use chrono::Local;
use serde::Serialize;
use sqlparser::ast::{
    Delete, Expr, GroupByExpr, JoinConstraint, JoinOperator, ObjectName, Query, SelectItem,
    SetExpr, Statement, TableFactor, TableWithJoins, Value,
};
use sqlparser::dialect::MySqlDialect;
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Token, TokenWithLocation, Tokenizer};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::State;
use tokio::sync::RwLock;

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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadDataInfo {
    pub is_local: bool,
    pub raw_path: String,
}

/// 基于 sqlparser Tokenizer（MySqlDialect）词法流提取 `LOAD DATA [LOW_PRIORITY|CONCURRENT] [LOCAL] INFILE '<path>'`
/// 免疫注释、字符串字面量与转义引号，零脆弱正则。
pub fn extract_load_data_info(sql: &str) -> Option<LoadDataInfo> {
    let dialect = MySqlDialect {};
    let tokens = Tokenizer::new(&dialect, sql).tokenize().ok()?;
    let meaningful: Vec<&Token> = tokens
        .iter()
        .filter(|t| !matches!(t, Token::Whitespace(_) | Token::EOF))
        .collect();
    if meaningful.len() < 4 {
        return None;
    }
    let is_word = |tok: &Token, target: &str| -> bool {
        matches!(tok, Token::Word(w) if w.value.eq_ignore_ascii_case(target))
    };
    if !is_word(meaningful[0], "LOAD") || !is_word(meaningful[1], "DATA") {
        return None;
    }
    let mut idx = 2;
    while idx < meaningful.len()
        && (is_word(meaningful[idx], "LOW_PRIORITY") || is_word(meaningful[idx], "CONCURRENT"))
    {
        idx += 1;
    }
    let mut is_local = false;
    if idx < meaningful.len() && is_word(meaningful[idx], "LOCAL") {
        is_local = true;
        idx += 1;
    }
    if idx >= meaningful.len() || !is_word(meaningful[idx], "INFILE") {
        return None;
    }
    idx += 1;
    if idx >= meaningful.len() {
        return None;
    }
    let raw_path = match meaningful[idx] {
        Token::SingleQuotedString(s) | Token::DoubleQuotedString(s) => s.clone(),
        _ => return None,
    };
    Some(LoadDataInfo { is_local, raw_path })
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

/* ==================== 阶段三：学习闭环统计、教学字典与 SQL 格式化 ==================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandStatItem {
    pub command: String,
    pub count: u32,
    pub title: String,
    pub tip: String,
    pub example: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LearningSummary {
    pub total_valid_sql: u32,
    pub top_commands: Vec<CommandStatItem>,
    pub markdown: String,
}

#[derive(Debug, Default)]
pub struct LearningTracker {
    pub total_valid_sql: u32,
    pub command_counts: HashMap<String, u32>,
}

pub struct LearningState {
    pub inner: Arc<RwLock<LearningTracker>>,
}

impl LearningState {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(LearningTracker::default())),
        }
    }

    pub async fn record_sql(&self, sql: &str) {
        let mut tracker = self.inner.write().await;
        tracker.record_sql_text(sql);
    }

    pub async fn summary(&self) -> LearningSummary {
        self.inner.read().await.build_summary()
    }
}

impl LearningTracker {
    pub fn record_sql_text(&mut self, sql: &str) {
        let dialect = MySqlDialect {};
        if let Ok(stmts) = Parser::parse_sql(&dialect, sql) {
            if stmts.is_empty() {
                return;
            }
            for stmt in &stmts {
                self.total_valid_sql += 1;
                self.collect_ast_commands(stmt);
            }
        } else if !sql.trim().is_empty() {
            self.total_valid_sql += 1;
            let first = sql
                .split_whitespace()
                .next()
                .unwrap_or("SQL")
                .to_ascii_uppercase();
            *self.command_counts.entry(first).or_insert(0) += 1;
        }
    }

    fn bump(&mut self, cmd: &str) {
        *self.command_counts.entry(cmd.to_string()).or_insert(0) += 1;
    }

    fn collect_ast_commands(&mut self, stmt: &Statement) {
        match stmt {
            Statement::Query(q) => {
                self.bump("SELECT");
                self.collect_query_clauses(q);
            }
            Statement::Insert(ins) => {
                self.bump(if ins.replace_into { "REPLACE" } else { "INSERT" });
            }
            Statement::Update { selection, .. } => {
                self.bump("UPDATE");
                if selection.is_some() {
                    self.bump("WHERE");
                }
            }
            Statement::Delete(del) => {
                self.bump("DELETE");
                if del.selection.is_some() {
                    self.bump("WHERE");
                }
            }
            Statement::CreateTable(_) | Statement::CreateDatabase { .. } | Statement::CreateIndex(_) => {
                self.bump("CREATE");
            }
            Statement::AlterTable { .. } => self.bump("ALTER"),
            Statement::Drop { .. } => self.bump("DROP"),
            Statement::Truncate { .. } => self.bump("TRUNCATE"),
            Statement::Explain { statement, .. } => {
                self.bump("EXPLAIN");
                self.collect_ast_commands(statement);
            }
            Statement::ExplainTable { .. } => self.bump("DESC"),
            Statement::ShowTables { .. }
            | Statement::ShowColumns { .. }
            | Statement::ShowCreate { .. }
            | Statement::ShowDatabases { .. } => self.bump("SHOW"),
            Statement::Use(_) => self.bump("USE"),
            Statement::Commit { .. } => self.bump("COMMIT"),
            Statement::Rollback { .. } => self.bump("ROLLBACK"),
            _ => {}
        }
    }

    fn collect_query_clauses(&mut self, q: &Query) {
        if let SetExpr::Select(sel) = q.body.as_ref() {
            if sel.from.iter().any(|twj| !twj.joins.is_empty()) {
                self.bump("JOIN");
            }
            if sel.selection.is_some() {
                self.bump("WHERE");
            }
            let has_group_by = match &sel.group_by {
                GroupByExpr::Expressions(exprs, _) => !exprs.is_empty(),
                GroupByExpr::All(_) => true,
            };
            if has_group_by {
                self.bump("GROUP BY");
            }
            if sel.having.is_some() {
                self.bump("HAVING");
            }
        }
        if q.order_by.as_ref().map(|o| !o.exprs.is_empty()).unwrap_or(false) {
            self.bump("ORDER BY");
        }
        if q.limit.is_some() {
            self.bump("LIMIT");
        }
    }

    pub fn build_summary(&self) -> LearningSummary {
        let mut entries: Vec<(String, u32)> = self
            .command_counts
            .iter()
            .map(|(k, v)| (k.clone(), *v))
            .collect();
        entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        entries.truncate(5);

        let top_commands: Vec<CommandStatItem> = entries
            .into_iter()
            .map(|(cmd, count)| {
                let (title, tip, example) = command_teaching_dict(&cmd);
                CommandStatItem {
                    command: cmd,
                    count,
                    title: title.to_string(),
                    tip: tip.to_string(),
                    example: example.to_string(),
                }
            })
            .collect();

        let mut md = String::new();
        md.push_str(&format!(
            "# CueSQL SQL 学习总结（{}）\n\n",
            Local::now().format("%Y-%m-%d %H:%M")
        ));
        md.push_str(&format!("- 本次会话有效执行 SQL 总数：**{}** 条\n\n", self.total_valid_sql));
        md.push_str("## Top 5 高频命令与核心要点\n\n");
        if top_commands.is_empty() {
            md.push_str("暂无有效 SQL 记录，快去执行几条查询吧！\n");
        } else {
            for (idx, item) in top_commands.iter().enumerate() {
                md.push_str(&format!(
                    "### {}. `{}`（使用 {} 次）— {}\n",
                    idx + 1,
                    item.command,
                    item.count,
                    item.title
                ));
                md.push_str(&format!("- **要点提示：** {}\n", item.tip));
                md.push_str(&format!("- **推荐示例：** `{}`\n\n", item.example));
            }
        }

        LearningSummary {
            total_valid_sql: self.total_valid_sql,
            top_commands,
            markdown: md,
        }
    }
}

fn command_teaching_dict(cmd: &str) -> (&'static str, &'static str, &'static str) {
    match cmd {
        "SELECT" => (
            "数据查询",
            "生产查询尽量只写需要的字段名并配合 LIMIT，避免 SELECT * 造成不必要的网络与内存开销。",
            "SELECT id, name FROM students LIMIT 100;",
        ),
        "WHERE" => (
            "条件过滤",
            "把高区分度、有索引的字段写在 WHERE 条件中，能大幅减少扫描行数。",
            "SELECT * FROM scores WHERE student_id = 1001;",
        ),
        "JOIN" => (
            "多表关联",
            "明确写出 INNER JOIN / LEFT JOIN 与 ON 关联条件，多表同名字段记得加表别名限定。",
            "SELECT s.name, sc.score FROM students s JOIN scores sc ON s.id = sc.student_id;",
        ),
        "GROUP BY" => (
            "分组聚合",
            "配合 COUNT/SUM/AVG 等聚合函数使用；SELECT 中的非聚合列应出现在 GROUP BY 中。",
            "SELECT class_name, COUNT(*) AS cnt FROM students GROUP BY class_name;",
        ),
        "ORDER BY" => (
            "结果排序",
            "默认升序 ASC，降序加 DESC；大数据量排序建议给排序字段建立索引避免 Using filesort。",
            "SELECT name, score FROM scores ORDER BY score DESC LIMIT 10;",
        ),
        "LIMIT" => (
            "分页与截断",
            "探索表数据时加上 LIMIT 可秒出结果并保护数据库性能。",
            "SELECT * FROM students LIMIT 20;",
        ),
        "INSERT" => (
            "插入数据",
            "显式列出目标字段名，避免表结构变更后列顺序错位。",
            "INSERT INTO students (name, age) VALUES ('张三', 18);",
        ),
        "UPDATE" => (
            "更新数据",
            "务必检查 WHERE 条件后再执行，重要修改建议先切到「沙盒模式」验证影响行数。",
            "UPDATE students SET age = 19 WHERE id = 1;",
        ),
        "DELETE" => (
            "删除数据",
            "切勿遗漏 WHERE 条件；不确定范围时可先用同条件的 SELECT 预览待删记录。",
            "DELETE FROM students WHERE id = 1;",
        ),
        "EXPLAIN" => (
            "执行计划体检",
            "重点观察 type 是否为 ALL（全表扫描）及 Extra 是否出现 Using filesort / Using temporary。",
            "EXPLAIN SELECT * FROM students WHERE name = '张三';",
        ),
        "CREATE" => (
            "创建对象",
            "建表建议显式指定主键、NOT NULL 约束与 utf8mb4 字符集。",
            "CREATE TABLE demo (id BIGINT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(64) NOT NULL);",
        ),
        "COMMIT" => (
            "提交事务",
            "将当前沙盒事务中所有未提交修改持久化到数据库。",
            "COMMIT;",
        ),
        "ROLLBACK" => (
            "回滚事务",
            "撤销当前沙盒事务中尚未提交的所有增删改操作。",
            "ROLLBACK;",
        ),
        _ => (
            "常用 SQL 指令",
            "保持良好缩进与关键字大写习惯，提升 SQL 可读性。",
            "SHOW TABLES;",
        ),
    }
}

#[tauri::command]
pub async fn get_learning_summary(
    learning: State<'_, LearningState>,
) -> Result<LearningSummary, String> {
    Ok(learning.summary().await)
}

#[tauri::command]
pub async fn export_learning_markdown(
    paths: State<'_, AppPaths>,
    learning: State<'_, LearningState>,
) -> Result<Option<String>, String> {
    let summary = learning.summary().await;
    let default_name = format!("CueSQL学习总结_{}.md", Local::now().format("%Y%m%d"));
    let data_dir = paths.data_dir.clone();

    let picked = rfd::FileDialog::new()
        .set_directory(&data_dir)
        .set_file_name(&default_name)
        .add_filter("Markdown 文件", &["md"])
        .save_file();

    if let Some(target_path) = picked {
        crate::paths::atomic_write_bytes(&target_path, summary.markdown.as_bytes())
            .map_err(|e| format!("写入学习总结 Markdown 失败：{}", e))?;
        return Ok(Some(target_path.to_string_lossy().into_owned()));
    }
    Ok(None)
}

/// 基于 sqlparser AST + Tokenizer 兜底检测语句是否包含 DDL（用于增量失效内存元数据缓存并通知前端自动刷新）
pub fn detect_ddl_invalidation(sql: &str) -> (bool, bool) {
    let dialect = MySqlDialect {};
    let mut has_ddl = false;
    let mut is_db_level = false;
    if let Ok(stmts) = Parser::parse_sql(&dialect, sql) {
        for stmt in stmts {
            match stmt {
                Statement::CreateDatabase { .. } => {
                    has_ddl = true;
                    is_db_level = true;
                }
                Statement::Drop { object_type, .. } => {
                    has_ddl = true;
                    if matches!(object_type, sqlparser::ast::ObjectType::Schema) {
                        is_db_level = true;
                    }
                }
                Statement::CreateTable(_)
                | Statement::CreateIndex(_)
                | Statement::CreateView { .. }
                | Statement::AlterTable { .. }
                | Statement::AlterView { .. }
                | Statement::Truncate { .. }
                | Statement::CreateProcedure { .. }
                | Statement::CreateFunction { .. } => {
                    has_ddl = true;
                }
                _ => {}
            }
        }
        if has_ddl && is_db_level {
            return (true, true);
        }
    }
    let (tok_ddl, tok_db) = detect_ddl_via_tokenizer(sql);
    (has_ddl || tok_ddl, is_db_level || tok_db)
}

fn detect_ddl_via_tokenizer(sql: &str) -> (bool, bool) {
    use sqlparser::tokenizer::{Token, Tokenizer};
    let dialect = MySqlDialect {};
    let Ok(tokens) = Tokenizer::new(&dialect, sql).tokenize() else {
        return (false, false);
    };
    let mut has_ddl = false;
    let mut is_db_level = false;
    let mut words: Vec<String> = Vec::new();
    let check_stmt = |words: &[String], has_ddl: &mut bool, is_db_level: &mut bool| {
        if words.len() < 2 {
            return;
        }
        let first = words[0].as_str();
        if !matches!(first, "CREATE" | "DROP" | "ALTER" | "RENAME" | "TRUNCATE") {
            return;
        }
        let mut idx = 1usize;
        while idx < words.len()
            && matches!(
                words[idx].as_str(),
                "OR" | "REPLACE"
                    | "ALGORITHM"
                    | "DEFINER"
                    | "SQL"
                    | "SECURITY"
                    | "TEMPORARY"
                    | "UNIQUE"
                    | "FULLTEXT"
                    | "SPATIAL"
                    | "EXTERNAL"
                    | "IF"
                    | "NOT"
                    | "EXISTS"
            )
        {
            idx += 1;
        }
        let second = if idx < words.len() {
            words[idx].as_str()
        } else {
            words[1].as_str()
        };
        if matches!(second, "DATABASE" | "SCHEMA")
            && matches!(first, "CREATE" | "DROP" | "ALTER")
        {
            *has_ddl = true;
            *is_db_level = true;
        } else if matches!(
            second,
            "TABLE" | "TABLES" | "VIEW" | "INDEX" | "TRIGGER" | "EVENT" | "PROCEDURE" | "FUNCTION"
        ) {
            *has_ddl = true;
        }
    };
    for tok in tokens {
        match tok {
            Token::Whitespace(_) => {}
            Token::SemiColon => {
                check_stmt(&words, &mut has_ddl, &mut is_db_level);
                words.clear();
            }
            Token::Word(w) => {
                if words.len() < 6 {
                    words.push(w.value.to_ascii_uppercase());
                }
            }
            _ => {
                // 非关键字起始时避免被后续字符串/符号干扰
                if words.is_empty() {
                    continue;
                }
            }
        }
    }
    check_stmt(&words, &mut has_ddl, &mut is_db_level);
    (has_ddl, is_db_level)
}

/// 大白话执行顺序拆解（基于 sqlparser AST，不依赖正则猜测子句边界）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlPlainStep {
    pub key: String,
    pub title: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlPlainWarning {
    pub title: String,
    pub detail: String,
    pub suggestion: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlPlainReport {
    pub summary: String,
    pub steps: Vec<SqlPlainStep>,
    pub warnings: Vec<SqlPlainWarning>,
}

fn object_label(name: &ObjectName) -> String {
    object_name_to_string(name)
}

fn simple_table_name(name: &ObjectName) -> String {
    name.to_string()
        .split('.')
        .last()
        .unwrap_or("")
        .trim_matches('`')
        .trim_matches('"')
        .to_lowercase()
}

fn table_factor_label(factor: &TableFactor) -> String {
    match factor {
        TableFactor::Table { name, .. } => object_label(name),
        TableFactor::Derived { subquery, .. } => format!("({})", subquery),
        _ => "子查询".to_string(),
    }
}

#[tauri::command]
pub async fn analyze_sql_plain(sql: String) -> Result<SqlPlainReport, String> {
    analyze_sql_plain_sync(&sql)
}

pub fn analyze_sql_plain_sync(sql: &str) -> Result<SqlPlainReport, String> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Err("请先选中一段 SQL 再拆解".to_string());
    }
    let dialect = MySqlDialect {};
    let mut stmts =
        Parser::parse_sql(&dialect, trimmed).map_err(|e| format!("这段 SQL 暂时无法解析：{}", e))?;
    if stmts.len() != 1 {
        return Err("一次只能拆解一条 SQL，请先选中单条查询语句".to_string());
    }
    let stmt = stmts.remove(0);
    let query = match stmt {
        Statement::Query(q) => q,
        _ => {
            return Err("语法透视目前支持 SELECT 查询语句，请选中一条 SELECT 再试".to_string());
        }
    };
    let select = match query.body.as_ref() {
        SetExpr::Select(s) => s,
        _ => {
            return Err("该查询包含 UNION 或多段集合运算，请拆开为单条 SELECT 后再试".to_string());
        }
    };

    let mut steps: Vec<SqlPlainStep> = Vec::new();
    let mut warnings: Vec<SqlPlainWarning> = Vec::new();

    let from_text = select
        .from
        .iter()
        .map(|twj| table_factor_label(&twj.relation))
        .collect::<Vec<_>>()
        .join("、");
    if from_text.is_empty() {
        steps.push(SqlPlainStep {
            key: "from".to_string(),
            title: "1 · 数据来源 FROM".to_string(),
            detail: "这条查询没有 FROM，直接从常量或表达式计算结果，不读取任何表。".to_string(),
        });
    } else {
        steps.push(SqlPlainStep {
            key: "from".to_string(),
            title: "1 · 数据来源 FROM".to_string(),
            detail: format!("先锁定原始数据表：{from_text}。后续所有筛选、关联与聚合都在这批行上进行。"),
        });
    }

    let mut join_texts = Vec::new();
    let mut right_table_names = Vec::new();
    for twj in &select.from {
        for join in &twj.joins {
            let (op_label, is_outer) = match &join.join_operator {
                JoinOperator::Inner(_) => ("INNER JOIN", false),
                JoinOperator::LeftOuter(_) => ("LEFT JOIN", true),
                JoinOperator::RightOuter(_) => ("RIGHT JOIN", true),
                JoinOperator::FullOuter(_) => ("FULL JOIN", true),
                JoinOperator::CrossJoin => ("CROSS JOIN", false),
                JoinOperator::LeftSemi(_) => ("LEFT SEMI JOIN", true),
                JoinOperator::RightSemi(_) => ("RIGHT SEMI JOIN", true),
                JoinOperator::LeftAnti(_) => ("LEFT ANTI JOIN", true),
                JoinOperator::RightAnti(_) => ("RIGHT ANTI JOIN", true),
                JoinOperator::CrossApply => ("CROSS APPLY", false),
                JoinOperator::OuterApply => ("OUTER APPLY", true),
                JoinOperator::AsOf { .. } => ("ASOF JOIN", true),
            };
            let constraint = match &join.join_operator {
                JoinOperator::Inner(c)
                | JoinOperator::LeftOuter(c)
                | JoinOperator::RightOuter(c)
                | JoinOperator::FullOuter(c)
                | JoinOperator::LeftSemi(c)
                | JoinOperator::RightSemi(c)
                | JoinOperator::LeftAnti(c)
                | JoinOperator::RightAnti(c) => Some(c),
                JoinOperator::AsOf { constraint, .. } => Some(constraint),
                _ => None,
            };
            let constraint_text = match constraint {
                Some(JoinConstraint::On(expr)) => format!(" ON {expr}"),
                Some(JoinConstraint::Using(cols)) => format!(
                    " USING ({})",
                    cols.iter().map(|c| c.value.clone()).collect::<Vec<_>>().join(", ")
                ),
                _ => String::new(),
            };
            let label = table_factor_label(&join.relation);
            join_texts.push(format!("{op_label} {label}{constraint_text}"));
            if is_outer {
                let name = match &join.relation {
                    TableFactor::Table { name, .. } => simple_table_name(name),
                    _ => String::new(),
                };
                if !name.is_empty() {
                    right_table_names.push((name, label));
                }
            }
        }
    }
    if !join_texts.is_empty() {
        steps.push(SqlPlainStep {
            key: "join".to_string(),
            title: "2 · 表关联 JOIN".to_string(),
            detail: format!(
                "接着把其他表按关联条件拼进来：{}。左连接会保留左表全部行，右表没有匹配时补空值。",
                join_texts.join("；")
            ),
        });
    }

    if let Some(where_expr) = &select.selection {
        steps.push(SqlPlainStep {
            key: "where".to_string(),
            title: "3 · 逐行筛选 WHERE".to_string(),
            detail: format!(
                "在分组之前逐行判断 {}。只保留条件为真的行；这里不能直接使用 COUNT/SUM 等聚合结果。",
                where_expr
            ),
        });
    }

    let group_exprs: Vec<String> = match &select.group_by {
        GroupByExpr::Expressions(exprs, _) => exprs.iter().map(|e| format!("{e}")).collect(),
        GroupByExpr::All(_) => vec!["ALL".to_string()],
    };
    if !group_exprs.is_empty() {
        steps.push(SqlPlainStep {
            key: "group".to_string(),
            title: "4 · 分组归并 GROUP BY".to_string(),
            detail: format!(
                "把分组键相同的行折叠成一组：{}。分组后 SELECT 只能输出分组键或聚合函数结果。",
                group_exprs.join("、")
            ),
        });
    }

    if let Some(having) = &select.having {
        steps.push(SqlPlainStep {
            key: "having".to_string(),
            title: "5 · 组级筛选 HAVING".to_string(),
            detail: format!(
                "分组完成后再筛掉整组：{}。这里可以写 COUNT/SUM 等聚合条件，和 WHERE 的执行时机不同。",
                having
            ),
        });
    }

    let projection = select
        .projection
        .iter()
        .map(|item| format!("{item}"))
        .collect::<Vec<_>>();
    let distinct = if select.distinct.is_some() { "去重后" } else { "" };
    steps.push(SqlPlainStep {
        key: "select".to_string(),
        title: if group_exprs.is_empty() {
            "6 · 计算输出列 SELECT".to_string()
        } else {
            "6 · 计算输出列 SELECT（分组之后）".to_string()
        },
        detail: format!(
            "{distinct}真正计算最终要展示的列：{}。注意 SELECT 并不是第一步执行，它发生在 FROM / WHERE / GROUP BY / HAVING 之后。",
            if projection.is_empty() { "*".to_string() } else { projection.join("、") }
        ),
    });

    if let Some(order_by) = &query.order_by {
        if !order_by.exprs.is_empty() {
            steps.push(SqlPlainStep {
                key: "order".to_string(),
                title: "7 · 结果排序 ORDER BY".to_string(),
                detail: format!(
                    "对 SELECT 计算出的结果排序：{order_by}。排序作用在最终输出列上，而不是原始表顺序。"
                ),
            });
        }
    }

    if let Some(limit) = &query.limit {
        steps.push(SqlPlainStep {
            key: "limit".to_string(),
            title: "8 · 截取结果 LIMIT".to_string(),
            detail: format!("最后只取排序后的前若干行：LIMIT {limit}。它发生在排序之后。"),
        });
    }

    // 易错点 1：LEFT/RIGHT JOIN 后在 WHERE 中过滤右表，会把外连接退化为内连接
    if let Some(where_expr) = &select.selection {
        let where_lower = format!("{where_expr}").to_lowercase();
        for (name, label) in &right_table_names {
            if where_lower.contains(name) {
                warnings.push(SqlPlainWarning {
                    title: "外连接可能被 WHERE 退化成内连接".to_string(),
                    detail: format!(
                        "你在 WHERE 里对右表 {label} 的列做了过滤。LEFT/RIGHT JOIN 先补空值，随后 WHERE 会把不满足条件的空行再次剔除，效果接近内连接。"
                    ),
                    suggestion: "如果希望保留左表全部行，请把右表过滤条件移动到 ON 子句，或显式允许空值（例如 IS NULL）。"
                        .to_string(),
                });
                break;
            }
        }
    }

    // 易错点 2：SELECT * / 非分组列与 GROUP BY 冲突
    if !group_exprs.is_empty() {
        let has_wildcard = select.projection.iter().any(|item| {
            matches!(
                item,
                SelectItem::Wildcard(_) | SelectItem::QualifiedWildcard(_, _)
            )
        });
        if has_wildcard {
            warnings.push(SqlPlainWarning {
                title: "SELECT * 与 GROUP BY 同时出现".to_string(),
                detail: "分组查询输出 * 会把未参与分组的普通列一起带出，开启严格分组检查时会被数据库拒绝，也容易误读聚合结果。"
                    .to_string(),
                suggestion: "只选择分组键与聚合列，例如 SELECT dept_id, COUNT(*) FROM ... GROUP BY dept_id。"
                    .to_string(),
            });
        } else {
            let group_text = group_exprs.join(",").to_lowercase();
            let suspicious = select.projection.iter().find_map(|item| match item {
                SelectItem::UnnamedExpr(Expr::Identifier(ident)) => {
                    let col = ident.value.to_lowercase();
                    if !group_text.contains(&col) {
                        Some(ident.value.clone())
                    } else {
                        None
                    }
                }
                SelectItem::ExprWithAlias {
                    expr: Expr::Identifier(ident),
                    ..
                } => {
                    let col = ident.value.to_lowercase();
                    if !group_text.contains(&col) {
                        Some(ident.value.clone())
                    } else {
                        None
                    }
                }
                _ => None,
            });
            if let Some(col) = suspicious {
                warnings.push(SqlPlainWarning {
                    title: "非分组列可能引发分组报错".to_string(),
                    detail: format!(
                        "SELECT 中直接输出了列 {col}，但它没有出现在 GROUP BY 里。严格分组模式下数据库会提示聚合列冲突。"
                    ),
                    suggestion: "把该列加入 GROUP BY，或用 MIN/MAX/ANY_VALUE 等聚合方式明确取值规则。"
                        .to_string(),
                });
            }
        }
    }

    let summary = if warnings.is_empty() {
        format!(
            "已按 MySQL 的真实执行顺序拆成 {} 个阶段。整体思路：先确定数据来源与关联，再逐行筛选、分组、组级筛选，最后才计算 SELECT 输出并排序截取。",
            steps.len()
        )
    } else {
        format!(
            "已按 MySQL 的真实执行顺序拆成 {} 个阶段，并发现 {} 个值得留意的小坑。先看执行顺序，再看下方提醒，理解会更快。",
            steps.len(),
            warnings.len()
        )
    };

    Ok(SqlPlainReport {
        summary,
        steps,
        warnings,
    })
}

/// 基于 sqlparser 词法流实现 SQL 一键美化（关键字大写、子句换行对齐、保留引号与注释）
pub fn format_sql_text(sql: &str) -> Result<String, String> {
    let stmts = split_statements(sql)?;
    if stmts.is_empty() {
        return Err("没有可格式化的 SQL 语句".to_string());
    }

    let dialect = MySqlDialect {};
    let mut formatted_list = Vec::with_capacity(stmts.len());

    for stmt in &stmts {
        let tokens = Tokenizer::new(&dialect, stmt)
            .tokenize()
            .map_err(|e| format!("SQL 格式化词法错误：{}", e.message))?;
        formatted_list.push(format_single_tokens(&tokens));
    }

    Ok(formatted_list.join(";\n\n") + if sql.trim_end().ends_with(';') { ";" } else { "" })
}

fn format_single_tokens(tokens: &[Token]) -> String {
    let major_keywords: &[&str] = &[
        "SELECT", "FROM", "WHERE", "GROUP", "BY", "HAVING", "ORDER", "ASC", "DESC", "LIMIT",
        "OFFSET", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "LEFT", "RIGHT",
        "INNER", "OUTER", "CROSS", "JOIN", "ON", "UNION", "ALL", "DISTINCT", "AS", "AND", "OR",
        "NOT", "IN", "IS", "NULL", "LIKE", "BETWEEN", "EXISTS", "CASE", "WHEN", "THEN", "ELSE",
        "END", "CREATE", "TABLE", "DATABASE", "IF", "ALTER", "DROP", "TRUNCATE", "EXPLAIN",
        "SHOW", "USE", "COMMIT", "ROLLBACK",
    ];
    let newline_before: &[&str] = &[
        "FROM", "WHERE", "GROUP", "HAVING", "ORDER", "LIMIT", "VALUES", "SET", "LEFT", "RIGHT",
        "INNER", "CROSS", "JOIN", "UNION",
    ];

    let meaningful: Vec<&Token> = tokens
        .iter()
        .filter(|t| !matches!(t, Token::Whitespace(_) | Token::EOF))
        .collect();

    let mut out = String::new();
    let mut paren_depth: usize = 0;

    for (idx, tok) in meaningful.iter().enumerate() {
        let prev = idx.checked_sub(1).and_then(|i| meaningful.get(i).copied());
        let next = meaningful.get(idx + 1).copied();

        match tok {
            Token::Word(w) => {
                let upper = w.value.to_ascii_uppercase();
                let is_major = w.quote_style.is_none() && major_keywords.contains(&upper.as_str());
                let word_text = if is_major {
                    upper.clone()
                } else {
                    tok.to_string()
                };

                let prev_is_join_mod = prev
                    .and_then(|p| match p {
                        Token::Word(pw) => Some(matches!(
                            pw.value.to_ascii_uppercase().as_str(),
                            "LEFT" | "RIGHT" | "INNER" | "OUTER" | "CROSS"
                        )),
                        _ => None,
                    })
                    .unwrap_or(false);

                let should_newline = paren_depth == 0
                    && w.quote_style.is_none()
                    && newline_before.contains(&upper.as_str())
                    && !(upper == "JOIN" && prev_is_join_mod);

                if should_newline && !out.is_empty() {
                    out.push('\n');
                } else if !out.is_empty() && needs_space_between(prev, tok) {
                    out.push(' ');
                }
                out.push_str(&word_text);
            }
            Token::LParen => {
                if !out.is_empty() && needs_space_between(prev, tok) {
                    out.push(' ');
                }
                out.push('(');
                paren_depth += 1;
            }
            Token::RParen => {
                paren_depth = paren_depth.saturating_sub(1);
                out.push(')');
            }
            Token::Comma => {
                out.push(',');
                if next.is_some() && paren_depth == 0 {
                    // 顶级 SELECT 列表逗号后保留空格，保持清爽紧凑
                }
            }
            Token::Period => {
                out.push('.');
            }
            _ => {
                if !out.is_empty() && needs_space_between(prev, tok) {
                    out.push(' ');
                }
                out.push_str(&tok.to_string());
            }
        }
    }

    out
}

fn needs_space_between(prev: Option<&Token>, curr: &Token) -> bool {
    let Some(p) = prev else {
        return false;
    };
    if matches!(p, Token::LParen | Token::Period) {
        return false;
    }
    if matches!(curr, Token::RParen | Token::Comma | Token::Period | Token::SemiColon) {
        return false;
    }
    if matches!(curr, Token::LParen) {
        // 函数名后紧跟 '(' 不加空格，关键字如 IN ( / VALUES ( 保留空格
        if let Token::Word(w) = p {
            let u = w.value.to_ascii_uppercase();
            return matches!(
                u.as_str(),
                "IN" | "VALUES" | "SET" | "EXISTS" | "AND" | "OR" | "NOT" | "ON" | "AS"
            );
        }
        return false;
    }
    true
}

#[tauri::command]
pub async fn format_sql(sql: String) -> Result<String, String> {
    format_sql_text(&sql)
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

    #[test]
    fn test_learning_tracker_top5_and_markdown() {
        let mut tracker = LearningTracker::default();
        tracker.record_sql_text("SELECT a.id FROM students a JOIN scores b ON a.id = b.student_id WHERE a.age > 18 ORDER BY b.score DESC LIMIT 10");
        tracker.record_sql_text("SELECT COUNT(*) FROM students WHERE class_name = '1班' GROUP BY class_name");
        tracker.record_sql_text("UPDATE students SET age = 20 WHERE id = 1");

        let summary = tracker.build_summary();
        assert_eq!(summary.total_valid_sql, 3);
        assert!(!summary.top_commands.is_empty());
        assert_eq!(summary.top_commands.len().min(5), summary.top_commands.len());
        assert_eq!(summary.top_commands[0].command, "WHERE");
        assert_eq!(summary.top_commands[0].count, 3);
        assert!(summary.markdown.contains("Top 5 高频命令与核心要点"));
        assert!(summary.markdown.contains("`WHERE`"));
    }

    #[test]
    fn test_format_sql_text_preserves_strings_and_formats_clauses() {
        let raw = "select id, name from students where note = 'hello;world' order by id desc limit 10;";
        let formatted = format_sql_text(raw).unwrap();
        assert_eq!(
            formatted,
            "SELECT id, name\nFROM students\nWHERE note = 'hello;world'\nORDER BY id DESC\nLIMIT 10;"
        );
    }

    #[test]
    fn test_analyze_sql_plain_execution_order_and_outer_join_warning() {
        let report = analyze_sql_plain_sync(
            "SELECT users.id, COUNT(*) FROM users LEFT JOIN orders ON orders.user_id = users.id \
             WHERE orders.status = 'paid' GROUP BY users.id ORDER BY users.id DESC LIMIT 10",
        )
        .unwrap();
        let keys = report.steps.iter().map(|s| s.key.as_str()).collect::<Vec<_>>();
        assert!(keys.contains(&"from"));
        assert!(keys.contains(&"join"));
        assert!(keys.contains(&"where"));
        assert!(keys.contains(&"group"));
        assert!(keys.contains(&"select"));
        assert!(keys.contains(&"order"));
        assert!(keys.contains(&"limit"));
        assert!(report.warnings.iter().any(|w| w.title.contains("外连接")));
        assert!(!report.summary.is_empty());
    }

    #[test]
    fn test_analyze_sql_plain_group_by_wildcard_warning_and_errors() {
        let report =
            analyze_sql_plain_sync("SELECT * FROM students GROUP BY class_name").unwrap();
        assert!(report.warnings.iter().any(|w| w.title.contains("GROUP BY")));
        assert!(analyze_sql_plain_sync("UPDATE students SET age = 1").is_err());
        assert!(analyze_sql_plain_sync("SELECT 1; SELECT 2").is_err());
    }

    #[test]
    fn test_extract_load_data_info_with_comments_and_quotes() {
        let d1 = extract_load_data_info(
            "/* comment */ LOAD DATA LOCAL INFILE 'C:/测试 目录/data.csv' INTO TABLE users;",
        )
        .unwrap();
        assert!(d1.is_local);
        assert_eq!(d1.raw_path, "C:/测试 目录/data.csv");

        let d2 = extract_load_data_info(
            "-- line comment\nLOAD DATA LOW_PRIORITY INFILE '/var/lib/mysql-files/a.csv' INTO TABLE t",
        )
        .unwrap();
        assert!(!d2.is_local);
        assert_eq!(d2.raw_path, "/var/lib/mysql-files/a.csv");

        assert!(extract_load_data_info("SELECT 'LOAD DATA LOCAL INFILE \"x\"'").is_none());
        assert!(extract_load_data_info("UPDATE t SET a = 1").is_none());
    }

    #[test]
    fn test_detect_ddl_invalidation_covers_db_and_table_ddl() {
        assert_eq!(detect_ddl_invalidation("CREATE DATABASE shop_db"), (true, true));
        assert_eq!(detect_ddl_invalidation("DROP DATABASE IF EXISTS shop_db"), (true, true));
        assert_eq!(
            detect_ddl_invalidation("ALTER DATABASE shop_db CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci"),
            (true, true)
        );
        assert_eq!(detect_ddl_invalidation("CREATE TABLE users (id INT PRIMARY KEY)"), (true, false));
        assert_eq!(detect_ddl_invalidation("ALTER TABLE users ADD COLUMN nick VARCHAR(32)"), (true, false));
        assert_eq!(detect_ddl_invalidation("RENAME TABLE users TO members"), (true, false));
        assert_eq!(detect_ddl_invalidation("DROP TABLE IF EXISTS users"), (true, false));
        assert_eq!(detect_ddl_invalidation("TRUNCATE TABLE users"), (true, false));
        assert_eq!(detect_ddl_invalidation("/* c */ CREATE VIEW v_users AS SELECT 1"), (true, false));
        assert_eq!(detect_ddl_invalidation("SELECT 'DROP TABLE users' AS txt"), (false, false));
        assert_eq!(detect_ddl_invalidation("UPDATE users SET a = 1 WHERE id = 2"), (false, false));
    }
}
