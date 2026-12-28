use crate::analyzer::{
    analyze_statement, split_statements,
    StatementKind,
};
use serde::Serialize;
use tauri::State;

use super::*;

/* ==================== 阶段三：EXPLAIN 体检、练习库与 CSV 拖拽导入 ==================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainStep {
    pub id: String,
    pub select_type: String,
    pub table: String,
    pub access_type: String,
    pub key: String,
    pub rows: String,
    pub extra: String,
    pub severity: String, // "good" | "warn" | "bad"
    pub explanation: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplainReport {
    pub sql: String,
    pub elapsed_ms: u128,
    pub steps: Vec<ExplainStep>,
    pub summary: String,
    pub raw_plan_text: Option<String>,
    pub is_raw_tree: bool,
}

fn find_explain_col(cols: &[QueryColumn], aliases: &[&str]) -> Option<usize> {
    cols.iter().position(|c| {
        let cname = c.name.trim();
        aliases.iter().any(|alias| cname.eq_ignore_ascii_case(alias))
    })
}

fn normalize_explain_cell(cell: Option<&CellValue>, fallback: &str) -> String {
    match cell {
        None => fallback.to_string(),
        Some(c) => {
            let trimmed = c.value.trim();
            if c.kind == "null"
                || trimmed.is_empty()
                || trimmed.eq_ignore_ascii_case("null")
                || trimmed == "-"
            {
                fallback.to_string()
            } else {
                trimmed.to_string()
            }
        }
    }
}

fn format_raw_explain_fallback_text(cols: &[QueryColumn], rows: &[Vec<CellValue>]) -> String {
    if cols.len() == 1
        && cols
            .first()
            .is_some_and(|c| c.name.trim().eq_ignore_ascii_case("EXPLAIN"))
    {
        let lines: Vec<String> = rows
            .iter()
            .filter_map(|r| r.first())
            .map(|c| {
                if c.kind == "null" {
                    "NULL".to_string()
                } else {
                    c.value.clone()
                }
            })
            .filter(|s| !s.trim().is_empty())
            .collect();
        if lines.is_empty() {
            return "（数据库返回了空的 EXPLAIN 文本结果）".to_string();
        }
        return lines.join("\n");
    }

    let mut out = Vec::with_capacity(rows.len() + 1);
    let header: Vec<&str> = cols.iter().map(|c| c.name.as_str()).collect();
    if !header.is_empty() {
        out.push(header.join(" | "));
    }
    for row in rows {
        let cells: Vec<String> = row
            .iter()
            .map(|c| {
                if c.kind == "null" {
                    "NULL".to_string()
                } else if c.value.trim().is_empty() {
                    "-".to_string()
                } else {
                    c.value.clone()
                }
            })
            .collect();
        out.push(cells.join(" | "));
    }
    if out.is_empty() {
        "（数据库未返回执行计划文本）".to_string()
    } else {
        out.join("\n")
    }
}

pub fn translate_explain_rows(
    sql: &str,
    cols: &[QueryColumn],
    rows: &[Vec<CellValue>],
    elapsed_ms: u128,
) -> ExplainReport {
    // 1. MySQL 9.7+/26.7+ TREE 或单列 EXPLAIN 原始文本结果：直接以等宽代码块展示，避免掉入空白兜底卡片
    if cols.len() == 1
        && cols
            .first()
            .is_some_and(|c| c.name.trim().eq_ignore_ascii_case("EXPLAIN"))
    {
        let raw_text = format_raw_explain_fallback_text(cols, rows);
        return ExplainReport {
            sql: sql.to_string(),
            elapsed_ms,
            steps: Vec::new(),
            summary: "当前数据库返回了树形/文本执行计划（单列 EXPLAIN），以下为原始执行计划输出：".to_string(),
            raw_plan_text: Some(raw_text),
            is_raw_tree: true,
        };
    }

    let get_cell = |row: &[CellValue], aliases: &[&str], fallback: &str| -> String {
        let cell = find_explain_col(cols, aliases).and_then(|i| row.get(i));
        normalize_explain_cell(cell, fallback)
    };

    let mut steps = Vec::with_capacity(rows.len());
    let mut has_full_scan = false;
    let mut has_filesort = false;

    for row in rows {
        let id = get_cell(row, &["id"], "1");
        let select_type = get_cell(row, &["select_type", "selectType"], "SIMPLE");
        let mut table = get_cell(row, &["table", "table_name", "tableName"], "未知");
        let access_type = get_cell(row, &["type", "access_type", "accessType"], "未知");
        let key = get_cell(row, &["key", "index", "index_name", "indexName"], "无");
        let est_rows = get_cell(row, &["rows", "est_rows", "estRows", "scanned_rows"], "0");
        let extra = get_cell(row, &["extra", "Extra"], "无");

        if table == "未知" && extra.contains("No tables used") {
            table = "无".to_string();
        }

        let mut notes = Vec::new();
        let mut severity = "good";

        match access_type.as_str() {
            "ALL" => {
                severity = "bad";
                has_full_scan = true;
                notes.push(format!(
                    "对表 `{}` 执行了全表扫描（预计扫描 {} 行），数据量大时可能较慢；建议检查 WHERE/JOIN 字段是否缺少索引。",
                    table, est_rows
                ));
            }
            "index" => {
                severity = "warn";
                notes.push(format!(
                    "遍历了整棵索引树（type=index，预计 {} 行），建议进一步收窄查询条件。",
                    est_rows
                ));
            }
            "range" => {
                notes.push(format!("使用索引 `{}` 进行范围扫描，效率较好。", key));
            }
            "ref" | "eq_ref" | "const" | "system" => {
                notes.push(format!(
                    "通过索引 `{}`（{}）精准定位数据（预计 {} 行），性能优秀。",
                    key, access_type, est_rows
                ));
            }
            _ => {
                if extra.contains("No tables used") {
                    notes.push("当前查询未涉及具体数据表（No tables used），无需索引扫描。".to_string());
                } else {
                    notes.push(format!("访问类型 `{}`，预计扫描 {} 行。", access_type, est_rows));
                }
            }
        }

        if extra != "无" && extra.contains("Using filesort") {
            if severity == "good" {
                severity = "warn";
            }
            has_filesort = true;
            notes.push("出现 Using filesort：ORDER BY 未能直接利用索引排序，需额外内存/磁盘排序。".to_string());
        }
        if extra != "无" && extra.contains("Using temporary") {
            severity = "bad";
            notes.push("出现 Using temporary：MySQL 创建了临时表处理分组/去重，建议优化 GROUP BY 或索引。".to_string());
        }
        if extra != "无" && extra.contains("Using index") && !extra.contains("Using index condition") {
            notes.push("命中覆盖索引（Using index），无需回表查询，速度极快。".to_string());
        }

        steps.push(ExplainStep {
            id,
            select_type,
            table,
            access_type,
            key,
            rows: est_rows,
            extra,
            severity: severity.to_string(),
            explanation: notes.join(" "),
        });
    }

    // 2. 若返回行非空但所有行均未解析出有效 type（如非结构化文本或异常表头），严禁误报「索引利用情况良好」
    let any_valid_type = steps.iter().any(|s| s.access_type != "未知");
    let any_no_tables = steps.iter().any(|s| s.extra.contains("No tables used"));
    if !steps.is_empty() && !any_valid_type && !any_no_tables {
        let raw_text = format_raw_explain_fallback_text(cols, rows);
        return ExplainReport {
            sql: sql.to_string(),
            elapsed_ms,
            steps: Vec::new(),
            summary: "未从返回结果中识别出标准 EXPLAIN 表格列（table / type / key / rows），已直接展示原始输出：".to_string(),
            raw_plan_text: Some(raw_text),
            is_raw_tree: true,
        };
    }

    let summary = if steps.is_empty() {
        "MySQL 未返回执行计划详情。".to_string()
    } else if has_full_scan {
        "体检结论：存在全表扫描（type=ALL），建议为高频过滤或关联列补充索引。".to_string()
    } else if has_filesort {
        "体检结论：整体命中索引，但存在文件排序（Using filesort），大表排序可考虑联合索引。".to_string()
    } else {
        "体检结论：索引利用情况良好，无明显全表扫描瓶颈。".to_string()
    };

    ExplainReport {
        sql: sql.to_string(),
        elapsed_ms,
        steps,
        summary,
        raw_plan_text: None,
        is_raw_tree: false,
    }
}

#[derive(Debug, Clone)]
pub struct PreparedExplainPlan {
    pub target_sql: String,
    pub plan: Vec<(String, PolicyEffect, Option<u32>)>,
    pub fallback_plan: Option<Vec<(String, PolicyEffect, Option<u32>)>>,
}

fn skip_leading_sql_ws_and_comments(mut text: &str) -> &str {
    loop {
        text = text.trim_start();
        if text.starts_with("--") || text.starts_with('#') {
            match text.find('\n') {
                Some(pos) => {
                    text = text.get(pos + 1..).unwrap_or("");
                    continue;
                }
                None => return "",
            }
        }
        if text.starts_with("/*") {
            if let Some(body) = text.get(2..) {
                if let Some(end_rel) = body.find("*/") {
                    text = body.get(end_rel + 2..).unwrap_or("");
                    continue;
                }
            }
            return "";
        }
        return text;
    }
}

fn strip_ascii_keyword_ci<'a>(text: &'a str, kw: &str) -> Option<&'a str> {
    let trimmed = skip_leading_sql_ws_and_comments(text);
    let prefix = trimmed.get(..kw.len())?;
    if !prefix.eq_ignore_ascii_case(kw) {
        return None;
    }
    let rest = trimmed.get(kw.len()..)?;
    if rest.chars().next().is_some_and(|c| c.is_whitespace()) {
        Some(rest)
    } else {
        None
    }
}

fn contains_explain_format_option(explain_body: &str) -> bool {
    let trimmed = skip_leading_sql_ws_and_comments(explain_body);
    if strip_ascii_keyword_ci(trimmed, "ANALYZE").is_some() {
        return true;
    }
    if let Some(after_fmt) = trimmed
        .get(..6)
        .filter(|p| p.eq_ignore_ascii_case("FORMAT"))
        .and_then(|_| trimmed.get(6..))
    {
        return after_fmt.trim_start().starts_with('=');
    }
    false
}

fn extract_explain_inner_sql(stmt: &str) -> Option<&str> {
    let after_explain = strip_ascii_keyword_ci(stmt, "EXPLAIN")?.trim_start();
    let body = skip_leading_sql_ws_and_comments(after_explain);
    if let Some(after_analyze) = strip_ascii_keyword_ci(body, "ANALYZE") {
        return Some(after_analyze.trim_start());
    }
    if let Some(after_fmt) = body
        .get(..6)
        .filter(|p| p.eq_ignore_ascii_case("FORMAT"))
        .and_then(|_| body.get(6..))
    {
        let rest = after_fmt.trim_start();
        if let Some(after_eq) = rest.strip_prefix('=') {
            let after_eq = after_eq.trim_start();
            let fmt_end = after_eq
                .char_indices()
                .find(|&(_, c)| !(c.is_ascii_alphanumeric() || c == '_'))
                .map(|(idx, _)| idx)
                .unwrap_or(after_eq.len());
            if fmt_end > 0 {
                if let Some(inner) = after_eq.get(fmt_end..).map(str::trim_start) {
                    if !inner.is_empty() {
                        return Some(inner);
                    }
                }
            }
        }
    }
    Some(body)
}

/// 将目标语句构造为 `(主语句 EXPLAIN FORMAT=TRADITIONAL ..., 可选 MariaDB 1064 回退裸 EXPLAIN ...)`。
/// 原理说明：MySQL 9.7 / 26.7+ 起默认 `explain_format` 改为 `TREE`，裸 `EXPLAIN` 仅返回单列树形文本导致结构化指标提取失败，
/// 故统一显式指定 `FORMAT=TRADITIONAL`；同时考虑到部分 MariaDB 版本不支持该语法会报 `1064`，保留裸 `EXPLAIN` 作为按需回退计划。
pub fn rewrite_explain_query(target: &str) -> (String, Option<String>) {
    let trimmed = target.trim();
    if let Some(after_explain) = strip_ascii_keyword_ci(trimmed, "EXPLAIN") {
        let body = skip_leading_sql_ws_and_comments(after_explain);
        if contains_explain_format_option(body) {
            return (trimmed.to_string(), None);
        }
        return (
            format!("EXPLAIN FORMAT=TRADITIONAL {}", body),
            Some(format!("EXPLAIN {}", body)),
        );
    }

    let clean_target = skip_leading_sql_ws_and_comments(trimmed);
    let body = if clean_target.is_empty() {
        trimmed
    } else {
        clean_target
    };
    (
        format!("EXPLAIN FORMAT=TRADITIONAL {}", body),
        Some(format!("EXPLAIN {}", body)),
    )
}

pub fn should_fallback_bare_explain(error_code: Option<u16>, has_fallback: bool) -> bool {
    has_fallback && error_code == Some(1064)
}

pub fn prepare_explain_plan(sql: &str) -> Result<PreparedExplainPlan, String> {
    let stmts = split_statements(sql)?;
    if stmts.is_empty() {
        return Err("请先输入或选中需要体检的 SQL 语句。".to_string());
    }

    let mut use_stmts = Vec::new();
    let mut target_stmt: Option<String> = None;

    for stmt in stmts {
        if extract_use_database_name(&stmt).is_some() {
            if target_stmt.is_none() {
                use_stmts.push(stmt);
            }
            continue;
        }
        let stmt_for_analysis = if strip_ascii_keyword_ci(&stmt, "EXPLAIN")
            .is_some_and(contains_explain_format_option)
        {
            extract_explain_inner_sql(&stmt).unwrap_or(stmt.as_str())
        } else {
            stmt.as_str()
        };
        let analyzed = analyze_statement(stmt_for_analysis)?;
        if matches!(analyzed.kind, StatementKind::ReadQuery | StatementKind::DmlWrite) {
            target_stmt = Some(stmt);
        } else if target_stmt.is_none() {
            return Err("EXPLAIN 仅支持 SELECT / UPDATE / DELETE / INSERT 语句的性能体检。".to_string());
        }
    }

    let target = target_stmt.ok_or_else(|| {
        "EXPLAIN 仅支持 SELECT / UPDATE / DELETE / INSERT 语句的性能体检。".to_string()
    })?;

    let (explain_query, fallback_query) = rewrite_explain_query(&target);

    let prefix_plan: Vec<(String, PolicyEffect, Option<u32>)> = use_stmts
        .into_iter()
        .map(|s| (s, PolicyEffect::None, None))
        .collect();

    let mut plan = prefix_plan.clone();
    plan.push((explain_query, PolicyEffect::None, None));

    let fallback_plan = fallback_query.map(|fb| {
        let mut p = prefix_plan;
        p.push((fb, PolicyEffect::None, None));
        p
    });

    Ok(PreparedExplainPlan {
        target_sql: target,
        plan,
        fallback_plan,
    })
}

#[tauri::command]
pub async fn explain_sql(
    state: State<'_, DbManagerState>,
    sql: String,
) -> Result<ExplainReport, String> {
    let prepared = prepare_explain_plan(&sql)?;
    let (mut res, _, mut err_opt) = run_plan_internal(&state, &prepared.plan, 200).await?;

    // MariaDB 轻量回退：仅当 FORMAT=TRADITIONAL 触发 1064 语法错误时自动回退裸 EXPLAIN <sql>
    if let Some((_, ref exec_err)) = err_opt {
        if should_fallback_bare_explain(exec_err.code, prepared.fallback_plan.is_some()) {
            if let Some(ref fb_plan) = prepared.fallback_plan {
                let (fb_res, _, fb_err) = run_plan_internal(&state, fb_plan, 200).await?;
                res = fb_res;
                err_opt = fb_err;
            }
        }
    }

    if let Some((_, exec_err)) = err_opt {
        return Err(exec_err.raw_error);
    }
    let r = res.ok_or_else(|| "EXPLAIN 未返回结果".to_string())?;
    if r.kind != "rows" || r.columns.is_empty() {
        return Err("MySQL 未返回可解析的 EXPLAIN 结果集。".to_string());
    }
    Ok(translate_explain_rows(
        &prepared.target_sql,
        &r.columns,
        &r.rows,
        r.elapsed_ms,
    ))
}

