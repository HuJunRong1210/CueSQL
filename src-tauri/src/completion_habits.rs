use crate::paths::AppPaths;
use crate::settings::SettingsState;
use serde::{Deserialize, Serialize};
use sqlparser::ast::{
    AssignmentTarget, Expr, FunctionArguments, GroupByExpr, JoinOperator, ObjectName, Query,
    SelectItem, SetExpr, Statement, TableFactor, TableWithJoins,
};
use sqlparser::dialect::MySqlDialect;
use sqlparser::parser::Parser;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::State;
use tokio::sync::RwLock;

pub const MAX_ENTRIES_PER_BUCKET: usize = 800;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(default)]
pub struct HabitEntry {
    pub count: u64,
    pub last_used_ts: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct CompletionHabitsStore {
    pub version: u32,
    pub columns: HashMap<String, HabitEntry>,
    pub tables: HashMap<String, HabitEntry>,
    pub keywords: HashMap<String, HabitEntry>,
}

impl Default for CompletionHabitsStore {
    fn default() -> Self {
        Self {
            version: 1,
            columns: HashMap::new(),
            tables: HashMap::new(),
            keywords: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompletionHabitSnapshot {
    pub columns: HashMap<String, f64>,
    pub tables: HashMap<String, f64>,
    pub keywords: HashMap<String, f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionAdoptionInput {
    pub scope: String,
    pub label: String,
    pub database: Option<String>,
    pub table: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExtractedHabits {
    pub columns: HashSet<String>,
    pub tables: HashSet<String>,
    pub keywords: HashSet<String>,
}

pub struct CompletionHabitState {
    pub paths: AppPaths,
    pub inner: Arc<RwLock<CompletionHabitsStore>>,
    pub dirty_seq: Arc<AtomicU64>,
}

fn current_unix_ts() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Frecency 计算：对数平滑频次 × 7 天半衰期时间衰减
pub fn compute_frecency_score(count: u64, last_used_ts: i64, now_ts: i64) -> f64 {
    if count == 0 {
        return 0.0;
    }
    let age_secs = (now_ts - last_used_ts).max(0) as f64;
    let age_days = age_secs / 86_400.0;
    let decay = (-std::f64::consts::LN_2 * (age_days / 7.0)).exp();
    (1.0 + (count as f64).ln_1p()) * decay
}

fn normalize_ident(s: &str) -> String {
    s.trim().trim_matches('`').to_ascii_lowercase()
}

pub fn make_table_scope_key(db: Option<&str>, table: &str) -> String {
    let t = normalize_ident(table);
    if t.is_empty() {
        return String::new();
    }
    if let Some(d) = db.map(normalize_ident).filter(|v| !v.is_empty()) {
        format!("{d}.{t}")
    } else {
        t
    }
}

pub fn make_column_scope_key(db: Option<&str>, table: Option<&str>, column: &str) -> String {
    let c = normalize_ident(column);
    if c.is_empty() {
        return String::new();
    }
    let t = table.map(normalize_ident).filter(|v| !v.is_empty());
    let d = db.map(normalize_ident).filter(|v| !v.is_empty());
    match (d, t) {
        (Some(db_name), Some(tbl_name)) => format!("{db_name}.{tbl_name}.{c}"),
        (None, Some(tbl_name)) => format!("{tbl_name}.{c}"),
        _ => String::new(),
    }
}

fn bump_entry(map: &mut HashMap<String, HabitEntry>, key: String, now_ts: i64, weight: u64) {
    if key.is_empty() || weight == 0 {
        return;
    }
    let e = map.entry(key).or_default();
    e.count = e.count.saturating_add(weight);
    e.last_used_ts = e.last_used_ts.max(now_ts);
}

pub fn prune_bucket(map: &mut HashMap<String, HabitEntry>, max_entries: usize, now_ts: i64) {
    if map.len() <= max_entries {
        return;
    }
    let mut ranked: Vec<(String, f64, i64)> = map
        .iter()
        .map(|(k, v)| (k.clone(), compute_frecency_score(v.count, v.last_used_ts, now_ts), v.last_used_ts))
        .collect();
    ranked.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.0.cmp(&b.0))
    });
    let keep: HashSet<String> = ranked.into_iter().take(max_entries).map(|(k, _, _)| k).collect();
    map.retain(|k, _| keep.contains(k));
}

impl CompletionHabitsStore {
    pub fn record_extracted(&mut self, extracted: &ExtractedHabits, now_ts: i64) {
        for t in &extracted.tables {
            bump_entry(&mut self.tables, t.clone(), now_ts, 1);
        }
        for c in &extracted.columns {
            bump_entry(&mut self.columns, c.clone(), now_ts, 1);
        }
        for k in &extracted.keywords {
            bump_entry(&mut self.keywords, k.clone(), now_ts, 1);
        }
        self.prune_all(MAX_ENTRIES_PER_BUCKET, now_ts);
    }

    pub fn record_adoption(&mut self, input: &CompletionAdoptionInput, now_ts: i64) {
        let scope = input.scope.trim().to_ascii_lowercase();
        let label = input.label.trim();
        if label.is_empty() {
            return;
        }
        match scope.as_str() {
            "column" => {
                let key = make_column_scope_key(
                    input.database.as_deref(),
                    input.table.as_deref(),
                    label,
                );
                if !key.is_empty() {
                    // Tab/Enter 主动采纳给予略高反馈 (+2) 加快贴近用户输入意图
                    bump_entry(&mut self.columns, key, now_ts, 2);
                }
            }
            "table" => {
                // label 若本身含 db.tbl，拆解规范化
                let parts: Vec<&str> = label.split('.').collect();
                let key = if parts.len() >= 2 {
                    make_table_scope_key(Some(parts[0]), parts[1])
                } else {
                    make_table_scope_key(input.database.as_deref(), label)
                };
                if !key.is_empty() {
                    bump_entry(&mut self.tables, key, now_ts, 2);
                }
            }
            "keyword" | "function" => {
                let kw = label.to_ascii_uppercase();
                if kw.len() >= 2 {
                    bump_entry(&mut self.keywords, kw, now_ts, 2);
                }
            }
            _ => {}
        }
        self.prune_all(MAX_ENTRIES_PER_BUCKET, now_ts);
    }

    pub fn prune_all(&mut self, max_per_bucket: usize, now_ts: i64) {
        prune_bucket(&mut self.columns, max_per_bucket, now_ts);
        prune_bucket(&mut self.tables, max_per_bucket, now_ts);
        prune_bucket(&mut self.keywords, max_per_bucket, now_ts);
    }

    pub fn to_snapshot(&self, now_ts: i64) -> CompletionHabitSnapshot {
        let map_scores = |src: &HashMap<String, HabitEntry>| -> HashMap<String, f64> {
            src.iter()
                .filter_map(|(k, v)| {
                    let score = compute_frecency_score(v.count, v.last_used_ts, now_ts);
                    if score > 0.05 {
                        Some((k.clone(), (score * 1000.0).round() / 1000.0))
                    } else {
                        None
                    }
                })
                .collect()
        };
        CompletionHabitSnapshot {
            columns: map_scores(&self.columns),
            tables: map_scores(&self.tables),
            keywords: map_scores(&self.keywords),
        }
    }
}

pub fn load_habits_from_disk(path: &Path) -> CompletionHabitsStore {
    let Ok(raw) = fs::read_to_string(path) else {
        return CompletionHabitsStore::default();
    };
    serde_json::from_str::<CompletionHabitsStore>(&raw).unwrap_or_default()
}

pub fn save_habits_to_disk(path: &Path, store: &CompletionHabitsStore) -> Result<(), String> {
    let json = serde_json::to_string_pretty(store)
        .map_err(|e| format!("序列化补全习惯失败：{}", e))?;
    crate::paths::atomic_write_bytes(path, json.as_bytes())
        .map_err(|e| format!("保存补全习惯失败：{}", e))
}

impl CompletionHabitState {
    pub fn load_or_init(paths: AppPaths) -> Self {
        let store = load_habits_from_disk(&paths.completion_habits_file);
        Self {
            paths,
            inner: Arc::new(RwLock::new(store)),
            dirty_seq: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn spawn_record_sql_ast(&self, sql: String, current_db: Option<String>) {
        let inner = Arc::clone(&self.inner);
        let dirty_seq = Arc::clone(&self.dirty_seq);
        let file_path = self.paths.completion_habits_file.clone();
        tokio::spawn(async move {
            let extracted = extract_habits_from_ast(&sql, current_db.as_deref());
            if extracted.tables.is_empty()
                && extracted.columns.is_empty()
                && extracted.keywords.is_empty()
            {
                return;
            }
            let now_ts = current_unix_ts();
            {
                let mut guard = inner.write().await;
                guard.record_extracted(&extracted, now_ts);
            }
            schedule_debounced_save(inner, dirty_seq, file_path);
        });
    }

    pub async fn record_adoption_async(&self, input: CompletionAdoptionInput) {
        let now_ts = current_unix_ts();
        {
            let mut guard = self.inner.write().await;
            guard.record_adoption(&input, now_ts);
        }
        schedule_debounced_save(
            Arc::clone(&self.inner),
            Arc::clone(&self.dirty_seq),
            self.paths.completion_habits_file.clone(),
        );
    }

    pub async fn snapshot(&self) -> CompletionHabitSnapshot {
        let now_ts = current_unix_ts();
        self.inner.read().await.to_snapshot(now_ts)
    }

    pub async fn clear_all(&self) -> Result<(), String> {
        let _ = self.dirty_seq.fetch_add(1, Ordering::SeqCst);
        {
            let mut guard = self.inner.write().await;
            *guard = CompletionHabitsStore::default();
        }
        if self.paths.completion_habits_file.exists() {
            fs::remove_file(&self.paths.completion_habits_file)
                .map_err(|e| format!("清空补全习惯文件失败：{}", e))?;
        }
        Ok(())
    }
}

fn schedule_debounced_save(
    inner: Arc<RwLock<CompletionHabitsStore>>,
    dirty_seq: Arc<AtomicU64>,
    file_path: std::path::PathBuf,
) {
    let my_seq = dirty_seq.fetch_add(1, Ordering::SeqCst) + 1;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(650)).await;
        if dirty_seq.load(Ordering::SeqCst) != my_seq {
            return;
        }
        let cloned = inner.read().await.clone();
        let _ = save_habits_to_disk(&file_path, &cloned);
    });
}

/* ==================== sqlparser AST 实体提取（零正则） ==================== */

#[derive(Default)]
struct ScopeCtx<'a> {
    current_db: Option<&'a str>,
    tables_in_scope: Vec<(Option<String>, String)>,
    aliases: HashMap<String, (Option<String>, String)>,
    out: ExtractedHabits,
}

fn parse_object_name_parts(name: &ObjectName) -> (Option<String>, String) {
    let parts: Vec<String> = name.0.iter().map(|p| normalize_ident(&p.value)).filter(|s| !s.is_empty()).collect();
    match parts.len() {
        0 => (None, String::new()),
        1 => (None, parts[0].clone()),
        _ => (Some(parts[parts.len() - 2].clone()), parts[parts.len() - 1].clone()),
    }
}

impl<'a> ScopeCtx<'a> {
    fn register_table(&mut self, name: &ObjectName, alias: Option<&str>) {
        let (explicit_db, tbl) = parse_object_name_parts(name);
        if tbl.is_empty() {
            return;
        }
        let eff_db = explicit_db.or_else(|| self.current_db.map(normalize_ident));
        let key = make_table_scope_key(eff_db.as_deref(), &tbl);
        if !key.is_empty() {
            self.out.tables.insert(key);
        }
        self.tables_in_scope.push((eff_db.clone(), tbl.clone()));
        self.aliases.insert(tbl.clone(), (eff_db.clone(), tbl.clone()));
        if let Some(a) = alias.map(normalize_ident).filter(|v| !v.is_empty()) {
            self.aliases.insert(a, (eff_db, tbl));
        }
    }

    fn record_column_parts(&mut self, parts: &[String]) {
        let clean: Vec<String> = parts.iter().map(|p| normalize_ident(p)).filter(|s| !s.is_empty()).collect();
        match clean.len() {
            0 => {}
            1 => {
                // 单标识符列：仅当当前作用域只有唯一明确的表时安全归入，避免多表串扰
                let col = &clean[0];
                if self.tables_in_scope.len() == 1 {
                    let (db_opt, tbl) = &self.tables_in_scope[0];
                    let key = make_column_scope_key(db_opt.as_deref(), Some(tbl), col);
                    if !key.is_empty() {
                        self.out.columns.insert(key);
                    }
                }
            }
            2 => {
                let qual = &clean[0];
                let col = &clean[1];
                let (db_opt, tbl) = if let Some((d, t)) = self.aliases.get(qual) {
                    (d.clone(), t.clone())
                } else {
                    (self.current_db.map(normalize_ident), qual.clone())
                };
                let key = make_column_scope_key(db_opt.as_deref(), Some(&tbl), col);
                if !key.is_empty() {
                    self.out.columns.insert(key);
                }
            }
            _ => {
                let db = &clean[clean.len() - 3];
                let tbl = &clean[clean.len() - 2];
                let col = &clean[clean.len() - 1];
                let key = make_column_scope_key(Some(db), Some(tbl), col);
                if !key.is_empty() {
                    self.out.columns.insert(key);
                }
            }
        }
    }

    fn bump_kw(&mut self, kw: &str) {
        self.out.keywords.insert(kw.to_ascii_uppercase());
    }

    fn visit_statement(&mut self, stmt: &Statement) {
        match stmt {
            Statement::Query(q) => {
                self.bump_kw("SELECT");
                self.visit_query(q);
            }
            Statement::Insert(ins) => {
                self.bump_kw(if ins.replace_into { "REPLACE" } else { "INSERT" });
                self.register_table(&ins.table_name, None);
                let saved_tables = self.tables_in_scope.clone();
                for col in &ins.columns {
                    self.record_column_parts(std::slice::from_ref(&col.value));
                }
                if ins.on.is_some() {
                    self.bump_kw("ON DUPLICATE KEY");
                }
                if let Some(ref src) = ins.source {
                    self.visit_query(src);
                }
                self.tables_in_scope = saved_tables;
            }
            Statement::Update {
                table,
                assignments,
                from,
                selection,
                ..
            } => {
                self.bump_kw("UPDATE");
                self.visit_table_with_joins(table);
                if let Some(f) = from {
                    self.visit_table_with_joins(f);
                }
                for a in assignments {
                    self.bump_kw("SET");
                    match &a.target {
                        AssignmentTarget::ColumnName(obj) => {
                            let parts: Vec<String> = obj.0.iter().map(|i| i.value.clone()).collect();
                            self.record_column_parts(&parts);
                        }
                        AssignmentTarget::Tuple(objs) => {
                            for obj in objs {
                                let parts: Vec<String> = obj.0.iter().map(|i| i.value.clone()).collect();
                                self.record_column_parts(&parts);
                            }
                        }
                    }
                    self.visit_expr(&a.value);
                }
                if let Some(sel) = selection {
                    self.bump_kw("WHERE");
                    self.visit_expr(sel);
                }
            }
            Statement::Delete(del) => {
                self.bump_kw("DELETE");
                for name in &del.tables {
                    self.register_table(name, None);
                }
                match &del.from {
                    sqlparser::ast::FromTable::WithFromKeyword(v)
                    | sqlparser::ast::FromTable::WithoutKeyword(v) => {
                        for twj in v {
                            self.visit_table_with_joins(twj);
                        }
                    }
                }
                if let Some(using) = &del.using {
                    for twj in using {
                        self.visit_table_with_joins(twj);
                    }
                }
                if let Some(sel) = &del.selection {
                    self.bump_kw("WHERE");
                    self.visit_expr(sel);
                }
            }
            Statement::Explain { statement, .. } => {
                self.bump_kw("EXPLAIN");
                self.visit_statement(statement);
            }
            Statement::AlterTable { name, .. } => {
                self.bump_kw("ALTER");
                self.register_table(name, None);
            }
            Statement::ShowColumns { table_name, .. } | Statement::ShowCreate { obj_name: table_name, .. } => {
                self.bump_kw("SHOW");
                self.register_table(table_name, None);
            }
            _ => {}
        }
    }

    fn visit_query(&mut self, q: &Query) {
        let saved_tables = self.tables_in_scope.clone();
        let saved_aliases = self.aliases.clone();

        if let Some(with) = &q.with {
            self.bump_kw("WITH");
            for cte in &with.cte_tables {
                self.visit_query(&cte.query);
            }
        }
        self.visit_set_expr(&q.body);
        if let Some(order_by) = &q.order_by {
            if !order_by.exprs.is_empty() {
                self.bump_kw("ORDER BY");
                for o in &order_by.exprs {
                    self.visit_expr(&o.expr);
                }
            }
        }
        if q.limit.is_some() {
            self.bump_kw("LIMIT");
        }

        self.tables_in_scope = saved_tables;
        self.aliases = saved_aliases;
    }

    fn visit_set_expr(&mut self, body: &SetExpr) {
        match body {
            SetExpr::Select(sel) => {
                if sel.distinct.is_some() {
                    self.bump_kw("DISTINCT");
                }
                if !sel.from.is_empty() {
                    self.bump_kw("FROM");
                }
                // 先注册 FROM / JOIN 表与别名，这样 SELECT 列表与 WHERE 中的列能准确映射表作用域
                for twj in &sel.from {
                    self.collect_table_with_joins_refs(twj);
                }
                for twj in &sel.from {
                    self.visit_join_constraints(twj);
                }
                for item in &sel.projection {
                    match item {
                        SelectItem::UnnamedExpr(e) => self.visit_expr(e),
                        SelectItem::ExprWithAlias { expr, .. } => self.visit_expr(expr),
                        _ => {}
                    }
                }
                if let Some(where_expr) = &sel.selection {
                    self.bump_kw("WHERE");
                    self.visit_expr(where_expr);
                }
                match &sel.group_by {
                    GroupByExpr::Expressions(exprs, _) if !exprs.is_empty() => {
                        self.bump_kw("GROUP BY");
                        for e in exprs {
                            self.visit_expr(e);
                        }
                    }
                    GroupByExpr::All(_) => {
                        self.bump_kw("GROUP BY");
                    }
                    _ => {}
                }
                if let Some(having) = &sel.having {
                    self.bump_kw("HAVING");
                    self.visit_expr(having);
                }
            }
            SetExpr::SetOperation { left, right, .. } => {
                self.bump_kw("UNION");
                self.visit_set_expr(left);
                self.visit_set_expr(right);
            }
            SetExpr::Query(inner) => self.visit_query(inner),
            SetExpr::Values(vals) => {
                self.bump_kw("VALUES");
                for row in &vals.rows {
                    for e in row {
                        self.visit_expr(e);
                    }
                }
            }
            _ => {}
        }
    }

    fn collect_table_with_joins_refs(&mut self, twj: &TableWithJoins) {
        self.visit_table_factor(&twj.relation);
        for j in &twj.joins {
            self.bump_kw("JOIN");
            match &j.join_operator {
                JoinOperator::Inner(_) => self.bump_kw("INNER JOIN"),
                JoinOperator::LeftOuter(_) => self.bump_kw("LEFT JOIN"),
                JoinOperator::RightOuter(_) => self.bump_kw("RIGHT JOIN"),
                JoinOperator::CrossJoin => self.bump_kw("CROSS JOIN"),
                _ => {}
            }
            self.visit_table_factor(&j.relation);
        }
    }

    fn visit_join_constraints(&mut self, twj: &TableWithJoins) {
        for j in &twj.joins {
            let constraint = match &j.join_operator {
                JoinOperator::Inner(c)
                | JoinOperator::LeftOuter(c)
                | JoinOperator::RightOuter(c)
                | JoinOperator::FullOuter(c)
                | JoinOperator::LeftSemi(c)
                | JoinOperator::RightSemi(c)
                | JoinOperator::LeftAnti(c)
                | JoinOperator::RightAnti(c) => Some(c),
                _ => None,
            };
            if let Some(c) = constraint {
                match c {
                    sqlparser::ast::JoinConstraint::On(e) => {
                        self.bump_kw("ON");
                        self.visit_expr(e);
                    }
                    sqlparser::ast::JoinConstraint::Using(cols) => {
                        self.bump_kw("USING");
                        for col in cols {
                            self.record_column_parts(std::slice::from_ref(&col.value));
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    fn visit_table_with_joins(&mut self, twj: &TableWithJoins) {
        self.collect_table_with_joins_refs(twj);
        self.visit_join_constraints(twj);
    }

    fn visit_table_factor(&mut self, tf: &TableFactor) {
        match tf {
            TableFactor::Table { name, alias, .. } => {
                self.register_table(name, alias.as_ref().map(|a| a.name.value.as_str()));
            }
            TableFactor::Derived { subquery, .. } => {
                self.visit_query(subquery);
            }
            TableFactor::NestedJoin { table_with_joins, .. } => {
                self.visit_table_with_joins(table_with_joins);
            }
            _ => {}
        }
    }

    fn visit_expr(&mut self, expr: &Expr) {
        match expr {
            Expr::Identifier(ident) => {
                self.record_column_parts(std::slice::from_ref(&ident.value));
            }
            Expr::CompoundIdentifier(idents) => {
                let parts: Vec<String> = idents.iter().map(|i| i.value.clone()).collect();
                self.record_column_parts(&parts);
            }
            Expr::Function(func) => {
                if let Some(last) = func.name.0.last() {
                    let fname = last.value.to_ascii_uppercase();
                    if !fname.is_empty() {
                        self.bump_kw(&fname);
                    }
                }
                if let FunctionArguments::List(arg_list) = &func.args {
                    for arg in &arg_list.args {
                        if let sqlparser::ast::FunctionArg::Unnamed(
                            sqlparser::ast::FunctionArgExpr::Expr(e),
                        )
                        | sqlparser::ast::FunctionArg::Named {
                            arg: sqlparser::ast::FunctionArgExpr::Expr(e),
                            ..
                        } = arg
                        {
                            self.visit_expr(e);
                        }
                    }
                }
            }
            Expr::BinaryOp { left, right, .. } => {
                self.visit_expr(left);
                self.visit_expr(right);
            }
            Expr::UnaryOp { expr: inner, .. }
            | Expr::Nested(inner)
            | Expr::IsNull(inner)
            | Expr::IsNotNull(inner)
            | Expr::Cast { expr: inner, .. } => {
                if matches!(expr, Expr::IsNull(_)) {
                    self.bump_kw("IS NULL");
                } else if matches!(expr, Expr::IsNotNull(_)) {
                    self.bump_kw("IS NOT NULL");
                } else if matches!(expr, Expr::Cast { .. }) {
                    self.bump_kw("CAST");
                }
                self.visit_expr(inner);
            }
            Expr::Between {
                expr: inner,
                low,
                high,
                ..
            } => {
                self.bump_kw("BETWEEN");
                self.visit_expr(inner);
                self.visit_expr(low);
                self.visit_expr(high);
            }
            Expr::InList { expr: inner, list, .. } => {
                self.bump_kw("IN");
                self.visit_expr(inner);
                for item in list {
                    self.visit_expr(item);
                }
            }
            Expr::InSubquery {
                expr: inner,
                subquery,
                ..
            } => {
                self.bump_kw("IN");
                self.visit_expr(inner);
                self.visit_query(subquery);
            }
            Expr::Like {
                expr: inner,
                pattern,
                ..
            } => {
                self.bump_kw("LIKE");
                self.visit_expr(inner);
                self.visit_expr(pattern);
            }
            Expr::Case {
                operand,
                conditions,
                results,
                else_result,
            } => {
                self.bump_kw("CASE");
                if let Some(op) = operand {
                    self.visit_expr(op);
                }
                for c in conditions {
                    self.visit_expr(c);
                }
                for r in results {
                    self.visit_expr(r);
                }
                if let Some(el) = else_result {
                    self.visit_expr(el);
                }
            }
            Expr::Exists { subquery, .. } => {
                self.bump_kw("EXISTS");
                self.visit_query(subquery);
            }
            Expr::Subquery(subquery) => {
                self.visit_query(subquery);
            }
            _ => {}
        }
    }
}

pub fn extract_habits_from_ast(sql: &str, current_db: Option<&str>) -> ExtractedHabits {
    let dialect = MySqlDialect {};
    let Ok(stmts) = Parser::parse_sql(&dialect, sql) else {
        return ExtractedHabits::default();
    };
    let mut ctx = ScopeCtx {
        current_db,
        ..Default::default()
    };
    for stmt in &stmts {
        ctx.visit_statement(stmt);
    }
    ctx.out
}

#[tauri::command]
pub async fn get_completion_habits(
    state: State<'_, CompletionHabitState>,
    settings_state: State<'_, SettingsState>,
) -> Result<CompletionHabitSnapshot, String> {
    let cfg = settings_state.get_snapshot().await;
    if !cfg.editor.smart_completion_habits {
        return Ok(CompletionHabitSnapshot::default());
    }
    Ok(state.snapshot().await)
}

#[tauri::command]
pub async fn record_completion_adoption(
    state: State<'_, CompletionHabitState>,
    settings_state: State<'_, SettingsState>,
    input: CompletionAdoptionInput,
) -> Result<(), String> {
    let cfg = settings_state.get_snapshot().await;
    if !cfg.editor.smart_completion_habits {
        return Ok(());
    }
    state.record_adoption_async(input).await;
    Ok(())
}

#[tauri::command]
pub async fn clear_completion_habits(state: State<'_, CompletionHabitState>) -> Result<(), String> {
    state.clear_all().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_test_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "cuesql_habits_test_{}_{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_ast_extracts_tables_columns_aliases_and_functions() {
        let sql = "SELECT u.name, COALESCE(COUNT(o.id), 0) FROM shop.orders o JOIN users u ON o.user_id = u.id WHERE u.status = 'active' GROUP BY u.id ORDER BY o.created_at DESC LIMIT 20";
        let ex = extract_habits_from_ast(sql, Some("app"));

        assert!(ex.tables.contains("shop.orders"));
        assert!(ex.tables.contains("app.users"));
        assert!(ex.columns.contains("app.users.name"));
        assert!(ex.columns.contains("app.users.status"));
        assert!(ex.columns.contains("app.users.id"));
        assert!(ex.columns.contains("shop.orders.id"));
        assert!(ex.columns.contains("shop.orders.user_id"));
        assert!(ex.columns.contains("shop.orders.created_at"));
        assert!(ex.keywords.contains("SELECT"));
        assert!(ex.keywords.contains("JOIN"));
        assert!(ex.keywords.contains("WHERE"));
        assert!(ex.keywords.contains("GROUP BY"));
        assert!(ex.keywords.contains("ORDER BY"));
        assert!(ex.keywords.contains("LIMIT"));
        assert!(ex.keywords.contains("COUNT"));
        assert!(ex.keywords.contains("COALESCE"));

        // 单表 UPDATE 与 INSERT 无修饰列也能准确归入当前库表
        let up = extract_habits_from_ast("UPDATE students SET score = 99 WHERE sno = '101'", Some("school"));
        assert!(up.tables.contains("school.students"));
        assert!(up.columns.contains("school.students.score"));
        assert!(up.columns.contains("school.students.sno"));
    }

    #[test]
    fn test_frecency_frequency_and_time_decay_ordering() {
        let now = 1_760_000_000_i64;
        let fresh_high = compute_frecency_score(8, now - 60, now);
        let fresh_low = compute_frecency_score(1, now - 60, now);
        let stale_old = compute_frecency_score(10, now - 28 * 86_400, now);

        assert!(fresh_high > fresh_low);
        assert!(fresh_low > stale_old);
    }

    #[test]
    fn test_scope_isolation_columns_and_tables() {
        let mut store = CompletionHabitsStore::default();
        let now = 1_760_000_000_i64;
        let ex1 = extract_habits_from_ast("SELECT score FROM db_a.students WHERE sno = 1", Some("db_a"));
        let ex2 = extract_habits_from_ast("SELECT name FROM db_b.students WHERE id = 1", Some("db_b"));
        store.record_extracted(&ex1, now);
        store.record_extracted(&ex2, now);

        let snap = store.to_snapshot(now);
        assert!(snap.columns.contains_key("db_a.students.score"));
        assert!(!snap.columns.contains_key("db_b.students.score"));
        assert!(snap.columns.contains_key("db_b.students.name"));
        assert!(!snap.columns.contains_key("db_a.students.name"));
        assert!(snap.tables.contains_key("db_a.students"));
        assert!(snap.tables.contains_key("db_b.students"));
    }

    #[test]
    fn test_habits_file_roundtrip_cap_pruning_and_clear() {
        let root = temp_test_root("roundtrip");
        let paths = AppPaths::build_from_root(root.clone(), "data").unwrap();
        paths.ensure_writable().unwrap();

        let mut store = CompletionHabitsStore::default();
        let now = 1_760_000_000_i64;
        for i in 0..20 {
            let count = if i == 19 { 20 } else { 1 };
            let ts = if i == 0 { now - 60 * 86_400 } else { now - i as i64 };
            store.columns.insert(
                format!("app.users.col_{i}"),
                HabitEntry {
                    count,
                    last_used_ts: ts,
                },
            );
        }
        prune_bucket(&mut store.columns, 5, now);
        assert_eq!(store.columns.len(), 5);
        assert!(store.columns.contains_key("app.users.col_19"));
        assert!(!store.columns.contains_key("app.users.col_0"));

        save_habits_to_disk(&paths.completion_habits_file, &store).unwrap();
        let loaded = load_habits_from_disk(&paths.completion_habits_file);
        assert_eq!(loaded.columns.len(), 5);
        assert_eq!(loaded.columns["app.users.col_19"].count, 20);

        let _ = fs::remove_dir_all(&root);
    }
}
