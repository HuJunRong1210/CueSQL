use crate::analyzer::{analyze_statement, extract_table_hints_from_tokens};
use crate::db_manager::SchemaMetadata;
use serde::Serialize;
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosisAction {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub primary: bool,
    #[serde(default)]
    pub payload: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ErrorDiagnosis {
    pub source: String, // "precheck" | "mysql" | "policy"
    pub code: Option<u16>,
    pub title: String,
    pub explanation: String,
    pub suggestion: String,
    pub fixed_sql: Option<String>,
    pub raw_error: String,
    #[serde(default)]
    pub actions: Vec<DiagnosisAction>,
}

/// 同步打印极速纯文本诊断信息至后台终端
pub fn print_terminal_diagnosis(diag: &ErrorDiagnosis) {
    eprintln!("================ [CueSQL 报错医生] ================");
    if let Some(c) = diag.code {
        eprintln!("错误码: {} | {}", c, diag.title);
    } else {
        eprintln!("诊断标题: {}", diag.title);
    }
    eprintln!("原因解析: {}", diag.explanation);
    eprintln!("修复建议: {}", diag.suggestion);
    if let Some(fixed) = &diag.fixed_sql {
        eprintln!("建议替换 SQL:\n{}", fixed);
    }
    eprintln!("原始信息: {}", diag.raw_error);
    eprintln!("===================================================");
}

/// 1. 执行前静态预检（受 settings.safety.enable_static_precheck 开关控制）
pub fn precheck_sql(sql: &str, enabled: bool) -> Option<ErrorDiagnosis> {
    if !enabled {
        return None;
    }

    // 1.1 检测引号/注释外的中文全角标点
    if let Some(diag) = check_chinese_punctuation(sql) {
        return Some(diag);
    }

    // 1.2 检测未闭合引号或不成对括号
    if let Some(diag) = check_unclosed_delimiters(sql) {
        return Some(diag);
    }

    // 1.3 检测常见 SQL 关键字拼写错误
    if let Some(diag) = check_keyword_typos(sql) {
        return Some(diag);
    }

    None
}

fn check_chinese_punctuation(sql: &str) -> Option<ErrorDiagnosis> {
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut escaped = false;

    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0;
    let mut line = 1usize;
    let mut col = 1usize;
    let mut found: Vec<(usize, usize, char, char)> = Vec::new();
    let mut fixed = String::with_capacity(sql.len());

    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();

        if ch == '\n' {
            in_line_comment = false;
            line += 1;
            col = 1;
            fixed.push(ch);
            i += 1;
            continue;
        }

        if in_line_comment {
            fixed.push(ch);
            col += 1;
            i += 1;
            continue;
        }

        if in_block_comment {
            fixed.push(ch);
            if ch == '*' && next == Some('/') {
                fixed.push('/');
                in_block_comment = false;
                i += 2;
                col += 2;
                continue;
            }
            i += 1;
            col += 1;
            continue;
        }

        if in_single || in_double {
            fixed.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if in_single && ch == '\'' {
                in_single = false;
            } else if in_double && ch == '"' {
                in_double = false;
            }
            i += 1;
            col += 1;
            continue;
        }

        if in_backtick {
            fixed.push(ch);
            if ch == '`' {
                in_backtick = false;
            }
            i += 1;
            col += 1;
            continue;
        }

        // 进入注释或引号
        if ch == '-' && next == Some('-') {
            in_line_comment = true;
            fixed.push(ch);
            i += 1;
            col += 1;
            continue;
        }
        if ch == '#' {
            in_line_comment = true;
            fixed.push(ch);
            i += 1;
            col += 1;
            continue;
        }
        if ch == '/' && next == Some('*') {
            in_block_comment = true;
            fixed.push(ch);
            fixed.push('*');
            i += 2;
            col += 2;
            continue;
        }
        if ch == '\'' {
            in_single = true;
            fixed.push(ch);
            i += 1;
            col += 1;
            continue;
        }
        if ch == '"' {
            in_double = true;
            fixed.push(ch);
            i += 1;
            col += 1;
            continue;
        }
        if ch == '`' {
            in_backtick = true;
            fixed.push(ch);
            i += 1;
            col += 1;
            continue;
        }

        let mapped = match ch {
            '，' => Some(','),
            '；' => Some(';'),
            '（' => Some('('),
            '）' => Some(')'),
            '‘' | '’' => Some('\''),
            '“' | '”' => Some('"'),
            '：' => Some(':'),
            _ => None,
        };

        if let Some(ascii) = mapped {
            found.push((line, col, ch, ascii));
            fixed.push(ascii);
        } else {
            fixed.push(ch);
        }

        i += 1;
        col += 1;
    }

    if found.is_empty() {
        return None;
    }

    let first = found[0];
    let items_desc: Vec<String> = found
        .iter()
        .take(5)
        .map(|(l, c, orig, asc)| format!("第{}行第{}列 `{}` -> `{}`", l, c, orig, asc))
        .collect();

    Some(ErrorDiagnosis {
        source: "precheck".to_string(),
        code: None,
        title: "静态预检拦截：SQL 中包含中文全角标点".to_string(),
        explanation: format!(
            "在 SQL 语法位置检测到 {} 处中文全角标点（{}），MySQL 无法识别全角符号。",
            found.len(),
            items_desc.join("、")
        ),
        suggestion: format!(
            "建议将第 {} 行第 {} 列起的中文标点替换为英文半角标点，或直接按 Enter 一键修复重跑。",
            first.0, first.1
        ),
        fixed_sql: Some(fixed),
        raw_error: format!("Precheck failed: Chinese punctuation at {}:{}", first.0, first.1),
        actions: Vec::new(),
    })
}

fn check_unclosed_delimiters(sql: &str) -> Option<ErrorDiagnosis> {
    let chars: Vec<char> = sql.chars().collect();
    let mut i = 0;
    let mut line = 1usize;
    let mut col = 1usize;

    let mut quote_open: Option<(char, usize, usize)> = None;
    let mut block_comment_open: Option<(usize, usize)> = None;
    let mut line_comment = false;
    let mut paren_stack: Vec<(usize, usize)> = Vec::new();
    let mut escaped = false;

    while i < chars.len() {
        let ch = chars[i];
        let next = chars.get(i + 1).copied();

        if ch == '\n' {
            line_comment = false;
            line += 1;
            col = 1;
            i += 1;
            continue;
        }

        if line_comment {
            i += 1;
            col += 1;
            continue;
        }

        if block_comment_open.is_some() {
            if ch == '*' && next == Some('/') {
                block_comment_open = None;
                i += 2;
                col += 2;
                continue;
            }
            i += 1;
            col += 1;
            continue;
        }

        if let Some((q, _, _)) = quote_open {
            if q != '`' && escaped {
                escaped = false;
            } else if q != '`' && ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote_open = None;
            }
            i += 1;
            col += 1;
            continue;
        }

        if ch == '-' && next == Some('-') {
            line_comment = true;
            i += 2;
            col += 2;
            continue;
        }
        if ch == '#' {
            line_comment = true;
            i += 1;
            col += 1;
            continue;
        }
        if ch == '/' && next == Some('*') {
            block_comment_open = Some((line, col));
            i += 2;
            col += 2;
            continue;
        }

        match ch {
            '\'' | '"' | '`' => quote_open = Some((ch, line, col)),
            '(' => paren_stack.push((line, col)),
            ')' if paren_stack.pop().is_none() => {
                return Some(ErrorDiagnosis {
                    source: "precheck".to_string(),
                    code: None,
                    title: "静态预检拦截：存在多余的右括号 `)`".to_string(),
                    explanation: format!("第 {} 行第 {} 列出现了没有匹配左括号 `(` 的右括号 `)`。", line, col),
                    suggestion: "请检查函数调用、条件分组或子查询括号是否配对。".to_string(),
                    fixed_sql: None,
                    raw_error: format!("Precheck failed: unmatched ')' at {}:{}", line, col),
                    actions: Vec::new(),
                });
            }
            _ => {}
        }

        i += 1;
        col += 1;
    }

    if let Some((q, ql, qc)) = quote_open {
        let mut fixed = sql.to_string();
        fixed.push(q);
        return Some(ErrorDiagnosis {
            source: "precheck".to_string(),
            code: None,
            title: format!("静态预检拦截：存在未闭合的引号 `{}`", q),
            explanation: format!("第 {} 行第 {} 列开始的 `{}` 引号在语句结束前未闭合。", ql, qc, q),
            suggestion: format!("请补全配对的 `{}` 引号，或按 Enter 在末尾自动补齐并重跑。", q),
            fixed_sql: Some(fixed),
            raw_error: format!("Precheck failed: unclosed quote '{}' at {}:{}", q, ql, qc),
            actions: Vec::new(),
        });
    }

    if let Some((cl, cc)) = block_comment_open {
        return Some(ErrorDiagnosis {
            source: "precheck".to_string(),
            code: None,
            title: "静态预检拦截：块注释 `/*` 未闭合".to_string(),
            explanation: format!("第 {} 行第 {} 列开始的 `/*` 注释缺少结束符 `*/`。", cl, cc),
            suggestion: "请在注释末尾补全 `*/`。".to_string(),
            fixed_sql: None,
            raw_error: format!("Precheck failed: unclosed block comment at {}:{}", cl, cc),
            actions: Vec::new(),
        });
    }

    if let Some((pl, pc)) = paren_stack.last() {
        return Some(ErrorDiagnosis {
            source: "precheck".to_string(),
            code: None,
            title: "静态预检拦截：存在未闭合的左括号 `(`".to_string(),
            explanation: format!("第 {} 行第 {} 列的左括号 `(` 缺少对应的右括号 `)`。", pl, pc),
            suggestion: "请检查子查询、INSERT 字段列表或条件表达式并补全 `)`。".to_string(),
            fixed_sql: None,
            raw_error: format!("Precheck failed: unclosed '(' at {}:{}", pl, pc),
            actions: Vec::new(),
        });
    }

    None
}

fn keyword_typo_replacement(word_upper: &str) -> Option<&'static str> {
    match word_upper {
        "SELCET" | "SLECT" | "SEELCT" | "SLCECT" | "SELEC" => Some("SELECT"),
        "FORM" | "FRMO" | "FOMR" => Some("FROM"),
        "WEHRE" | "WHRE" | "WHER" | "WERE" => Some("WHERE"),
        "UPADTE" | "UDPATE" | "UPDAT" => Some("UPDATE"),
        "DELEET" | "DELTE" | "DLEETE" => Some("DELETE"),
        "INSRET" | "ISNERT" | "INSRT" => Some("INSERT"),
        "VALUSE" | "VAULES" => Some("VALUES"),
        "GROPU" | "GRUOP" => Some("GROUP"),
        "OREDR" | "ODRER" => Some("ORDER"),
        "LIMTI" | "LMII" | "LIMT" => Some("LIMIT"),
        "TABEL" | "TBALE" => Some("TABLE"),
        "CREAT" | "CRAETE" => Some("CREATE"),
        "DATABSE" | "DATABAS" => Some("DATABASE"),
        "JION" | "JOINN" => Some("JOIN"),
        "HAVNG" | "HAIVNG" => Some("HAVING"),
        "DISTICT" | "DISINCT" => Some("DISTINCT"),
        _ => None,
    }
}

fn check_keyword_typos(sql: &str) -> Option<ErrorDiagnosis> {
    let bytes = sql.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_line_comment = false;
    let mut in_block_comment = false;
    let mut escaped = false;

    let mut replacements: Vec<(usize, usize, String, &'static str)> = Vec::new();

    while i < bytes.len() {
        let b = bytes[i];
        let next = bytes.get(i + 1).copied();

        if b == b'\n' {
            in_line_comment = false;
            i += 1;
            continue;
        }
        if in_line_comment {
            i += 1;
            continue;
        }
        if in_block_comment {
            if b == b'*' && next == Some(b'/') {
                in_block_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }
        if in_single || in_double {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if (in_single && b == b'\'') || (in_double && b == b'"') {
                in_single = false;
                in_double = false;
            }
            i += 1;
            continue;
        }
        if in_backtick {
            if b == b'`' {
                in_backtick = false;
            }
            i += 1;
            continue;
        }

        if b == b'-' && next == Some(b'-') {
            in_line_comment = true;
            i += 2;
            continue;
        }
        if b == b'#' {
            in_line_comment = true;
            i += 1;
            continue;
        }
        if b == b'/' && next == Some(b'*') {
            in_block_comment = true;
            i += 2;
            continue;
        }
        if b == b'\'' {
            in_single = true;
            i += 1;
            continue;
        }
        if b == b'"' {
            in_double = true;
            i += 1;
            continue;
        }
        if b == b'`' {
            in_backtick = true;
            i += 1;
            continue;
        }

        if b.is_ascii_alphabetic() {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &sql[start..i];
            let prev_is_dot = start > 0 && bytes[start - 1] == b'.';
            if !prev_is_dot {
                if let Some(correct) = keyword_typo_replacement(&word.to_ascii_uppercase()) {
                    replacements.push((start, i, word.to_string(), correct));
                }
            }
            continue;
        }

        i += 1;
    }

    if replacements.is_empty() {
        return None;
    }

    let mut fixed = String::with_capacity(sql.len() + 16);
    let mut cursor = 0;
    let mut desc = Vec::new();
    for (s, e, orig, corr) in &replacements {
        fixed.push_str(&sql[cursor..*s]);
        fixed.push_str(corr);
        cursor = *e;
        desc.push(format!("`{}` -> `{}`", orig, corr));
    }
    fixed.push_str(&sql[cursor..]);

    Some(ErrorDiagnosis {
        source: "precheck".to_string(),
        code: None,
        title: "静态预检拦截：疑似 SQL 关键字拼写错误".to_string(),
        explanation: format!("检测到常见的关键字拼写笔误：{}。", desc.join("、")),
        suggestion: "已自动生成纠正后的 SQL，可直接按 Enter 一键修复并重跑。".to_string(),
        fixed_sql: Some(fixed),
        raw_error: format!("Precheck failed: keyword typo {}", desc.join(", ")),
        actions: Vec::new(),
    })
}

/// 2. 执行后 MySQL 错误码解析（仅测试复用入口，生产主流程统一调用 diagnose_mysql_error_with_code）
#[cfg(test)]
pub fn diagnose_mysql_error(
    raw_error: &str,
    sql: &str,
    metadata: &SchemaMetadata,
    active_db: Option<&str>,
) -> ErrorDiagnosis {
    diagnose_mysql_error_with_code(None, raw_error, sql, metadata, active_db)
}

pub fn diagnose_mysql_error_with_code(
    explicit_code: Option<u16>,
    raw_error: &str,
    sql: &str,
    metadata: &SchemaMetadata,
    active_db: Option<&str>,
) -> ErrorDiagnosis {
    let lower = raw_error.to_ascii_lowercase();
    if lower.contains("handler is not specified")
        || lower.contains("local infile error")
        || lower.contains("nohandler")
    {
        return ErrorDiagnosis {
            source: "mysql".to_string(),
            code: None,
            title: "客户端未启用 LOCAL INFILE 本地文件读取处理器".to_string(),
            explanation: "当前语句触发了 MySQL LOCAL INFILE 请求，但驱动未注册可放行的本地文件读取处理器（已出于安全原因阻止服务端任意读取本机文件）。".to_string(),
            suggestion: "请确认 SQL 为显式 `LOAD DATA LOCAL INFILE '<完整绝对路径>'` 且文件真实存在、可读；如需通过 SQL CMD 命令行导入，可在连接/设置中开启「允许本地文件导入」；大文件建议优先使用 CueSQL 内置流式导入向导。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        };
    }

    let code = explicit_code.or_else(|| extract_mysql_error_code(raw_error));

    match code {
        Some(1054) => diagnose_1054_unknown_column(raw_error, sql, metadata, active_db),
        Some(1146) => diagnose_1146_missing_table(raw_error, sql, metadata, active_db),
        Some(1049) => diagnose_1049_unknown_db(raw_error, sql, metadata),
        Some(3948) | Some(1148) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code,
            title: format!("MySQL {}：服务端已禁用本地文件导入 (local_infile)", code.unwrap()),
            explanation: "LOAD DATA LOCAL INFILE 需要客户端与 MySQL 服务端同时开启 `local_infile` 才能生效，当前服务端拒绝了本次本地文件加载请求。".to_string(),
            suggestion: "可点击下方按钮尝试临时执行 `SET GLOBAL local_infile = ON;`（需要 SUPER / SYSTEM_VARIABLES_ADMIN 权限，重启 MySQL 后会失效）；永久生效请在 my.ini / my.cnf 的 [mysqld] 段添加 `local_infile=1` 并重启服务。可用 `SHOW VARIABLES LIKE 'local_infile';` 自检。若无管理员权限，请改用 CueSQL 内置流式 .sql / CSV 导入向导。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: vec![
                DiagnosisAction {
                    id: "enable_local_infile".to_string(),
                    label: "临时开启服务端 local_infile".to_string(),
                    primary: true,
                    payload: None,
                },
                DiagnosisAction {
                    id: "copy_check_local_infile".to_string(),
                    label: "复制检测 SQL".to_string(),
                    primary: false,
                    payload: Some("SHOW VARIABLES LIKE 'local_infile';".to_string()),
                },
            ],
        },
        Some(1290) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code: Some(1290),
            title: "MySQL 1290：受 secure_file_priv 目录或只读限制拦截".to_string(),
            explanation: "当前语句（如不带 LOCAL 的 LOAD DATA INFILE 或 SELECT ... INTO OUTFILE）被 MySQL 服务端安全目录变量 `secure_file_priv`（或只读模式）拒绝。".to_string(),
            suggestion: "先运行 `SHOW VARIABLES LIKE 'secure_file_priv';` 查看允许的服务端目录；若导入客户端本机文件，请改用 `LOAD DATA LOCAL INFILE`（需双端开启 local_infile）或 CueSQL 内置流式导入向导。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: vec![DiagnosisAction {
                id: "copy_check_secure_priv".to_string(),
                label: "复制查看 secure_file_priv".to_string(),
                primary: false,
                payload: Some("SHOW VARIABLES LIKE 'secure_file_priv';".to_string()),
            }],
        },
        Some(1044) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code: Some(1044),
            title: "MySQL 1044：当前账号无权访问目标数据库".to_string(),
            explanation: "连接成功，但当前账号未被授予访问目标数据库的权限。".to_string(),
            suggestion: "请运行 `SHOW GRANTS;` 核对账号主机匹配（`%` / `localhost`）与库级授权，或联系管理员执行 `GRANT ALL PRIVILEGES ON db.* TO 'user'@'host';`。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        },
        Some(1142) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code: Some(1142),
            title: "MySQL 1142：缺少执行该语句的表/库操作权限".to_string(),
            explanation: "当前 MySQL 账号缺乏本次 SQL 所需的具体命令权限（如 SELECT / INSERT / UPDATE / CREATE / DROP）。".to_string(),
            suggestion: "请运行 `SHOW GRANTS;` 核对权限清单，确认账号的主机来源匹配（`localhost` 与 `%` 在 MySQL 中视为不同账号）。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        },
        Some(1227) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code: Some(1227),
            title: "MySQL 1227：权限不足（需要管理员/系统权限）".to_string(),
            explanation: "当前操作需要更高权限（如 SUPER、SYSTEM_VARIABLES_ADMIN 或 RELOAD），普通账号无法执行。".to_string(),
            suggestion: "请使用具有管理员权限的账号连接，或联系 DBA 授权 / 代为执行；可通过 `SHOW GRANTS;` 查看当前账号权限。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        },
        Some(1064) => {
            let near_hint = extract_near_and_line(raw_error);
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1064),
                title: "MySQL 1064：SQL 语法错误".to_string(),
                explanation: if near_hint.is_empty() {
                    "MySQL 解析 SQL 时遇到无法识别的语法结构。".to_string()
                } else {
                    format!("SQL 语法解析失败：{}。", near_hint)
                },
                suggestion: "请重点检查报错附近是否遗漏逗号、引号、关键字顺序有误，或使用了 MySQL 保留字未加反引号 `` ` ``。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1045) => {
            let user_part = extract_single_quoted_subject(raw_error, "Access denied for user ");
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1045),
                title: "MySQL 1045：数据库认证被拒绝".to_string(),
                explanation: match user_part {
                    Some(u) => format!("账号 '{}' 登录被拒绝：用户名或密码错误，或无权从当前主机访问 MySQL。", u),
                    None => "用户名、密码不正确，或该账号未被授权从当前主机访问 MySQL。".to_string(),
                },
                suggestion: "请在连接管理中核对用户名和密码（注意大小写），并确认 MySQL 用户 host 权限是否包含当前 IP/localhost。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1062) => {
            let val = extract_single_quoted_subject(raw_error, "Duplicate entry ");
            let key = extract_single_quoted_subject(raw_error, "for key ");
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1062),
                title: "MySQL 1062：主键或唯一索引值重复".to_string(),
                explanation: match (val, key) {
                    (Some(v), Some(k)) => format!("唯一约束冲突：写入的值 '{}' 在索引/主键 '{}' 上已存在重复记录。", v, k),
                    (Some(v), None) => format!("唯一约束冲突：值 '{}' 与表内已有主键或唯一索引发生重复。", v),
                    _ => "当前写入的值与表中已有记录在 PRIMARY KEY 或 UNIQUE 约束上发生冲突。".to_string(),
                },
                suggestion: "请更换唯一的键值，或改用 `INSERT IGNORE` / `ON DUPLICATE KEY UPDATE` 处理冲突记录。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1451) => {
            let fk = extract_backtick_or_quoted_subject(raw_error, "CONSTRAINT ");
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1451),
                title: "MySQL 1451：外键约束拦截删除/更新（父表行被引用）".to_string(),
                explanation: match fk {
                    Some(name) => format!("无法删除或修改父表记录：正受到外键约束 `{}` 的引用保护，InnoDB 阻止了该操作以防止孤立数据。", name),
                    None => "您试图删除或修改的记录正被子表中的外键引用，InnoDB 阻止了该操作以防止孤立数据。".to_string(),
                },
                suggestion: "请先删除或更新子表中关联的引用记录，再操作父表。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1452) => {
            let fk = extract_backtick_or_quoted_subject(raw_error, "CONSTRAINT ");
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1452),
                title: "MySQL 1452：外键约束拦截插入/更新（父表不存在对应键）".to_string(),
                explanation: match fk {
                    Some(name) => format!("无法写入或更新子表记录：违反外键约束 `{}`，父表中找不到对应的关联主键值。", name),
                    None => "写入的外键字段值在关联的父表主键/索引中找不到对应记录。".to_string(),
                },
                suggestion: "请先在父表中插入对应主键值，或检查外键列的值是否填写有误。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1364) => {
            let field = extract_single_quoted_subject(raw_error, "Field ");
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1364),
                title: "MySQL 1364：必填字段未传值且无默认值".to_string(),
                explanation: match field {
                    Some(f) => format!("必填字段 '{}' 未在 INSERT 中传值，且建表定义没有设置 DEFAULT 默认值。", f),
                    None => "INSERT 语句省略了某个 NOT NULL 且没有设置 DEFAULT 默认值的字段。".to_string(),
                },
                suggestion: "请在 INSERT 字段列表及 VALUES 中补充该字段的值，或修改表结构为其添加 DEFAULT。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1366) => {
            let col = extract_single_quoted_subject(raw_error, "for column ");
            let val = extract_single_quoted_subject(raw_error, "value: ");
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1366),
                title: "MySQL 1366：字段数据类型或字符集不匹配".to_string(),
                explanation: match (col, val) {
                    (Some(c), Some(v)) => format!("类型或编码不匹配：无法将值 '{}' 写入字段 '{}'。", v, c),
                    _ => "向数值列传入了非数字文本，或向非 utf8mb4 字段写入了 Emoji 等四字节字符。".to_string(),
                },
                suggestion: "请检查字段值类型是否与建表定义一致；若含 Emoji，请确认列字符集为 `utf8mb4`。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1406) => {
            let col = extract_single_quoted_subject(raw_error, "for column ");
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1406),
                title: "MySQL 1406：写入数据超出字段最大长度".to_string(),
                explanation: match col {
                    Some(c) => format!("数据长度超限：写入字段 '{}' 的文本长度超出了表定义的最大限制。", c),
                    None => "插入或更新的字符串长度超过了表定义中 VARCHAR(N)/CHAR(N) 的上限。".to_string(),
                },
                suggestion: "请缩短输入文本，或使用 `ALTER TABLE ... MODIFY` 扩大字段长度。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1048) => {
            let col = extract_single_quoted_subject(raw_error, "Column ");
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1048),
                title: "MySQL 1048：非空字段不允许写入 NULL".to_string(),
                explanation: match col {
                    Some(c) => format!("非空约束拦截：字段 '{}' 定义为 NOT NULL，不允许写入 NULL 值。", c),
                    None => "目标列定义为 `NOT NULL`，但当前语句试图写入 `NULL` 值。".to_string(),
                },
                suggestion: "请为该列提供非空有效值，或检查表达式结果是否为 NULL。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1242) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code: Some(1242),
            title: "MySQL 1242：标量子查询返回了多行结果".to_string(),
            explanation: "在 `=`、`>` 或 SELECT 列位置使用的标量子查询返回了超过 1 行记录。".to_string(),
            suggestion: "请将比较符 `=` 改为 `IN`，或在子查询中添加更精确的 `WHERE` / `LIMIT 1` 条件。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        },
        Some(1052) => {
            let col = extract_single_quoted_subject(raw_error, "Column ");
            let clause = raw_error
                .find(" in ")
                .and_then(|idx| extract_single_quoted_subject(&raw_error[idx..], " in "));
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code: Some(1052),
                title: "MySQL 1052：多表查询字段存在歧义".to_string(),
                explanation: match (col, clause) {
                    (Some(c), Some(cl)) => format!("在{}中引用了多个表共有的字段 '{}'，MySQL 无法确定归属哪张表。", translate_clause_cn(&cl), c),
                    (Some(c), None) => format!("多表联查时字段 '{}' 存在歧义，无法确定归属哪张表。", c),
                    _ => "JOIN 多张表时，多个表中均存在同名字段，MySQL 无法确定引用哪张表。".to_string(),
                },
                suggestion: "请为该字段加上表名或表别名限定前缀，例如 `s.id`。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions: Vec::new(),
            }
        }
        Some(1205) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code: Some(1205),
            title: "MySQL 1205：等待行锁超时".to_string(),
            explanation: "其他未提交的事务长期占用了目标行锁，导致当前语句等待超时。".to_string(),
            suggestion: "请检查是否有未提交的沙盒/外部事务挂起，提交或回滚后重试。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        },
        Some(1213) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code: Some(1213),
            title: "MySQL 1213：检测到事务死锁".to_string(),
            explanation: "两个并发事务相互等待对方持有的锁资源，MySQL 已自动回滚其中一个事务以打破僵局。".to_string(),
            suggestion: "请重试当前事务，并尽量确保多表更新按固定顺序访问记录。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        },
        Some(1317) => ErrorDiagnosis {
            source: "mysql".to_string(),
            code: Some(1317),
            title: "MySQL 1317：查询已被强制中断".to_string(),
            explanation: "当前正在执行的慢查询已响应 `KILL QUERY` 强停指令并安全终止。".to_string(),
            suggestion: "可优化查询条件或添加 `LIMIT` 后再重新运行。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        },
        Some(2002 | 2003 | 2013) => {
            let is_refused = lower.contains("10061") || lower.contains("connection refused") || lower.contains("can't connect");
            let actions = if is_refused {
                vec![
                    DiagnosisAction {
                        id: "detect_start_mysql".to_string(),
                        label: "检测并启动本机 MySQL 服务".to_string(),
                        primary: true,
                        payload: None,
                    },
                    DiagnosisAction {
                        id: "open_service_manager".to_string(),
                        label: "打开服务管理器".to_string(),
                        primary: false,
                        payload: None,
                    },
                    DiagnosisAction {
                        id: "copy_start_cmd".to_string(),
                        label: "复制启动命令".to_string(),
                        primary: false,
                        payload: None,
                    },
                ]
            } else {
                Vec::new()
            };
            ErrorDiagnosis {
                source: "mysql".to_string(),
                code,
                title: format!("MySQL {}：网络连接异常或本机服务未启动", code.unwrap()),
                explanation: "无法连接到 MySQL 服务端（或连接过程中被中断）。若连接的是 127.0.0.1 / localhost，通常是本机 MySQL 服务未启动。".to_string(),
                suggestion: "请点击下方按钮检测并启动本机 MySQL 服务、打开服务管理器，或复制启动命令手动执行；如连接远端请按 F5 自检端口与防火墙。".to_string(),
                fixed_sql: None,
                raw_error: raw_error.to_string(),
                actions,
            }
        }
        _ => ErrorDiagnosis {
            source: "mysql".to_string(),
            code,
            title: match code {
                Some(c) => format!("MySQL 错误 {}", c),
                None => "SQL 执行报错".to_string(),
            },
            explanation: raw_error.to_string(),
            suggestion: "请根据上方 MySQL 原始提示核对语句、表名或权限。".to_string(),
            fixed_sql: None,
            raw_error: raw_error.to_string(),
            actions: Vec::new(),
        },
    }
}

fn translate_clause_cn(clause: &str) -> String {
    match clause.trim().to_ascii_lowercase().as_str() {
        "field list" => "查询字段列表（field list）".to_string(),
        "where clause" => "WHERE 条件子句（where clause）".to_string(),
        "order clause" => "ORDER BY 排序子句（order clause）".to_string(),
        "group statement" => "GROUP BY 分组子句（group statement）".to_string(),
        "on clause" => "JOIN ON 关联条件（on clause）".to_string(),
        "having clause" => "HAVING 过滤子句（having clause）".to_string(),
        other => format!("'{}' 子句", other),
    }
}

fn diagnose_1054_unknown_column(
    raw_error: &str,
    sql: &str,
    metadata: &SchemaMetadata,
    active_db: Option<&str>,
) -> ErrorDiagnosis {
    let raw_col = extract_single_quoted_subject(raw_error, "Unknown column ");
    let in_clause = raw_error
        .find("Unknown column ")
        .and_then(|idx| extract_single_quoted_subject(&raw_error[idx..], " in "));

    let (alias_prefix, bare_col) = match raw_col.as_deref() {
        Some(s) if s.contains('.') => {
            let mut parts = s.rsplitn(2, '.');
            let col = parts.next().unwrap_or(s);
            let prefix = parts.next();
            (prefix, col.to_string())
        }
        Some(s) => (None, s.to_string()),
        None => (None, String::new()),
    };

    let candidates = gather_column_candidates(sql, metadata, active_db);
    let guessed = if !bare_col.is_empty() {
        best_fuzzy_match(&bare_col, &candidates)
    } else {
        None
    };

    let fixed_sql = guessed.as_ref().and_then(|best| {
        if let Some(full) = raw_col.as_deref() {
            let replacement = match alias_prefix {
                Some(p) => format!("{}.{}", p, best),
                None => best.clone(),
            };
            replace_identifier_in_sql(sql, full, &replacement)
        } else {
            None
        }
    });

    let explanation = match (&raw_col, &in_clause) {
        (Some(c), Some(cl)) => format!(
            "在{}中找不到字段 '{}'。",
            translate_clause_cn(cl),
            c
        ),
        (Some(c), None) => format!("在目标表或查询上下文中找不到字段 '{}'。", c),
        _ => "SQL 中引用了不存在的字段名。".to_string(),
    };

    let suggestion = match &guessed {
        Some(best) => format!(
            "您是不是想输入字段 `{}`？已生成修复 SQL，可直接按 Enter 一键替换重跑。",
            best
        ),
        None => "请展开左侧表字段树核对拼写，或注意表别名是否正确。".to_string(),
    };

    ErrorDiagnosis {
        source: "mysql".to_string(),
        code: Some(1054),
        title: "MySQL 1054：未知字段 (Unknown column)".to_string(),
        explanation,
        suggestion,
        fixed_sql,
        raw_error: raw_error.to_string(),
        actions: Vec::new(),
    }
}

fn diagnose_1146_missing_table(
    raw_error: &str,
    sql: &str,
    metadata: &SchemaMetadata,
    active_db: Option<&str>,
) -> ErrorDiagnosis {
    let raw_tbl = extract_single_quoted_subject(raw_error, "Table ");
    let (db_prefix, bare_tbl) = match raw_tbl.as_deref() {
        Some(s) if s.contains('.') => {
            let mut parts = s.splitn(2, '.');
            let db = parts.next();
            let tbl = parts.next().unwrap_or(s);
            (db, tbl.to_string())
        }
        Some(s) => (active_db, s.to_string()),
        None => (active_db, String::new()),
    };

    let mut candidates = Vec::new();
    if let Some(db) = db_prefix {
        if let Some(tbls) = metadata.tables.get(db) {
            candidates.extend(tbls.iter().cloned());
        }
    }
    if candidates.is_empty() {
        for tbls in metadata.tables.values() {
            candidates.extend(tbls.iter().cloned());
        }
    }

    let guessed = if !bare_tbl.is_empty() {
        best_fuzzy_match(&bare_tbl, &candidates)
    } else {
        None
    };

    let fixed_sql = guessed.as_ref().and_then(|best| {
        if !bare_tbl.is_empty() {
            replace_identifier_in_sql(sql, &bare_tbl, best)
        } else {
            None
        }
    });

    let explanation = match &raw_tbl {
        Some(t) => format!("在数据库中找不到名为 '{}' 的数据表。", t),
        None => "SQL 引用的数据表不存在。".to_string(),
    };

    let suggestion = match &guessed {
        Some(best) => format!(
            "您是不是想查询表 `{}`？已生成修复 SQL，按 Enter 即可一键替换重跑。",
            best
        ),
        None => "请核对表名拼写及顶部当前默认数据库是否正确。".to_string(),
    };

    ErrorDiagnosis {
        source: "mysql".to_string(),
        code: Some(1146),
        title: "MySQL 1146：数据表不存在 (Table doesn't exist)".to_string(),
        explanation,
        suggestion,
        fixed_sql,
        raw_error: raw_error.to_string(),
        actions: Vec::new(),
    }
}

fn diagnose_1049_unknown_db(
    raw_error: &str,
    sql: &str,
    metadata: &SchemaMetadata,
) -> ErrorDiagnosis {
    let raw_db = extract_single_quoted_subject(raw_error, "Unknown database ");
    let guessed = raw_db
        .as_deref()
        .and_then(|db| best_fuzzy_match(db, &metadata.databases));
    let fixed_sql = match (&raw_db, &guessed) {
        (Some(orig), Some(best)) => replace_identifier_in_sql(sql, orig, best),
        _ => None,
    };

    ErrorDiagnosis {
        source: "mysql".to_string(),
        code: Some(1049),
        title: "MySQL 1049：未知数据库 (Unknown database)".to_string(),
        explanation: format!(
            "MySQL 服务端中不存在名为 '{}' 的数据库。",
            raw_db.as_deref().unwrap_or("?")
        ),
        suggestion: match &guessed {
            Some(best) => format!("您是不是想使用数据库 `{}`？可按 Enter 一键修复。", best),
            None => "请确认数据库已创建，或在顶部下拉框选择已有数据库。".to_string(),
        },
        fixed_sql,
        raw_error: raw_error.to_string(),
        actions: Vec::new(),
    }
}

/// 精准从错误字符串兜底提取 MySQL 错误码：
/// 1. 优先识别 `ERROR <5位SQLSTATE> (<4位错误码>)`（如 mysql_async 的 `ERROR 42S22 (1054)` / `ERROR 42000 (1064)`）
/// 2. 兼容标准 CLI 格式 `ERROR <4位错误码> (<5位SQLSTATE>)`（如 `ERROR 1064 (42000)`）
/// 3. 兼容 Debug 输出 `code: <code>`
pub fn extract_mysql_error_code(raw: &str) -> Option<u16> {
    if let Some(pos) = raw.find("ERROR ") {
        let rest = raw[pos + 6..].trim_start();
        let first_tok: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect();
        let after_first = rest[first_tok.len()..].trim_start();
        let paren_tok = after_first.strip_prefix('(').map(|inner| {
            inner
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric())
                .collect::<String>()
        });

        // 1. 若括号内是合法错误码（非 5 位 SQLSTATE，MySQL 错误码为 1000~5999 等 3~4 位数字）
        if let Some(ref p) = paren_tok {
            if !p.is_empty() && p.len() != 5 && p.chars().all(|c| c.is_ascii_digit()) {
                if let Ok(code) = p.parse::<u16>() {
                    return Some(code);
                }
            }
        }
        // 2. 否则若首个 token 是合法错误码（非 5 位 SQLSTATE 如 42000）
        if !first_tok.is_empty()
            && first_tok.len() != 5
            && first_tok.chars().all(|c| c.is_ascii_digit())
        {
            if let Ok(code) = first_tok.parse::<u16>() {
                return Some(code);
            }
        }
    }
    if let Some(pos) = raw.find("code: ") {
        let rest = &raw[pos + 6..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(code) = digits.parse::<u16>() {
            return Some(code);
        }
    }
    None
}

fn extract_single_quoted_subject(raw: &str, prefix: &str) -> Option<String> {
    let idx = raw.find(prefix)?;
    let rest = &raw[idx + prefix.len()..];
    let q_start = rest.find('\'')?;
    let after_q = &rest[q_start + 1..];
    let q_end = after_q.find('\'')?;
    Some(after_q[..q_end].to_string())
}

fn extract_backtick_or_quoted_subject(raw: &str, prefix: &str) -> Option<String> {
    let idx = raw.find(prefix)?;
    let rest = &raw[idx + prefix.len()..];
    if let Some(q) = rest.chars().find(|c| *c == '`' || *c == '\'') {
        let pos = rest.find(q)?;
        let after = &rest[pos + 1..];
        let end = after.find(q)?;
        return Some(after[..end].to_string());
    }
    None
}

fn extract_near_and_line(raw: &str) -> String {
    let near = extract_single_quoted_subject(raw, "near ");
    let line = raw
        .find("at line ")
        .map(|idx| {
            raw[idx + 8..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
        })
        .filter(|s| !s.is_empty());

    match (near, line) {
        (Some(n), Some(l)) => format!("在 '{}' 附近（第 {} 行）存在语法异常", n, l),
        (Some(n), None) => format!("在 '{}' 附近存在语法异常", n),
        (None, Some(l)) => format!("第 {} 行附近存在语法异常", l),
        _ => String::new(),
    }
}

fn gather_column_candidates(
    sql: &str,
    metadata: &SchemaMetadata,
    active_db: Option<&str>,
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    // 1. 优先从 AST 解析提取的表名收集字段，解析失败时回退分词提取
    let table_hints = match analyze_statement(sql) {
        Ok(analyzed) if !analyzed.referenced_tables.is_empty() => analyzed.referenced_tables,
        _ => extract_table_hints_from_tokens(sql),
    };
    for hint in &table_hints {
        if hint.contains('.') {
            if let Some(cols) = metadata.columns.get(hint) {
                for c in cols {
                    if seen.insert(c.name.clone()) {
                        out.push(c.name.clone());
                    }
                }
            }
        } else if let Some(db) = active_db {
            let key = format!("{}.{}", db, hint);
            if let Some(cols) = metadata.columns.get(&key) {
                for c in cols {
                    if seen.insert(c.name.clone()) {
                        out.push(c.name.clone());
                    }
                }
            }
        }
    }

    // 2. 若未能精确匹配到表名，则回退当前数据库所有表的字段
    if out.is_empty() {
        if let Some(db) = active_db {
            let prefix = format!("{}.", db);
            for (k, cols) in &metadata.columns {
                if k.starts_with(&prefix) {
                    for c in cols {
                        if seen.insert(c.name.clone()) {
                            out.push(c.name.clone());
                        }
                    }
                }
            }
        }
    }

    // 3. 再兜底全量缓存字段
    if out.is_empty() {
        for cols in metadata.columns.values() {
            for c in cols {
                if seen.insert(c.name.clone()) {
                    out.push(c.name.clone());
                }
            }
        }
    }

    out
}

fn best_fuzzy_match(target: &str, candidates: &[String]) -> Option<String> {
    let t_lower = target.to_ascii_lowercase();
    let max_dist = (t_lower.chars().count() / 2).max(2);
    let mut best: Option<(usize, String)> = None;

    for cand in candidates {
        let c_lower = cand.to_ascii_lowercase();
        if c_lower == t_lower {
            return Some(cand.clone());
        }
        let dist = levenshtein(&t_lower, &c_lower);
        if dist <= max_dist {
            match &best {
                Some((best_dist, _)) if dist >= *best_dist => {}
                _ => best = Some((dist, cand.clone())),
            }
        }
    }

    best.map(|(_, s)| s)
}

fn levenshtein(a: &str, b: &str) -> usize {
    let va: Vec<char> = a.chars().collect();
    let vb: Vec<char> = b.chars().collect();
    let (m, n) = (va.len(), vb.len());
    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0; n + 1];

    for i in 1..=m {
        curr[0] = i;
        for j in 1..=n {
            let cost = usize::from(va[i - 1] != vb[j - 1]);
            curr[j] = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[n]
}

fn replace_identifier_in_sql(sql: &str, target: &str, replacement: &str) -> Option<String> {
    if target.is_empty() {
        return None;
    }
    let bytes = sql.as_bytes();
    let target_len = target.len();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;

    while i + target_len <= bytes.len() {
        let b = bytes[i];
        if in_single || in_double {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if (in_single && b == b'\'') || (in_double && b == b'"') {
                in_single = false;
                in_double = false;
            }
            i += 1;
            continue;
        }
        if b == b'\'' {
            in_single = true;
            i += 1;
            continue;
        }
        if b == b'"' {
            in_double = true;
            i += 1;
            continue;
        }

        if sql.is_char_boundary(i)
            && sql.is_char_boundary(i + target_len)
            && sql[i..i + target_len].eq_ignore_ascii_case(target)
        {
            let left_ok = i == 0 || !is_ident_char(bytes[i - 1]);
            let right_ok =
                i + target_len == bytes.len() || !is_ident_char(bytes[i + target_len]);
            if left_ok && right_ok {
                let mut out = String::with_capacity(sql.len() + replacement.len());
                out.push_str(&sql[..i]);
                out.push_str(replacement);
                out.push_str(&sql[i + target_len..]);
                return Some(out);
            }
        }
        i += 1;
    }
    None
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// 将 MySQL 连接阶段的底层错误（TCP/DNS/TLS/认证/权限/库名）翻译为直白的中文提示与排查建议
pub fn translate_connection_error(
    err: &mysql_async::Error,
    host: &str,
    port: u16,
    user: &str,
    database: Option<&str>,
) -> String {
    let raw = err.to_string();
    match err {
        mysql_async::Error::Server(server_err) => translate_connection_error_from_raw(
            &raw,
            Some(server_err.code),
            host,
            port,
            user,
            database,
        ),
        mysql_async::Error::Io(mysql_async::IoError::Io(io_err)) => {
            use std::io::ErrorKind;
            let os_code = io_err.raw_os_error();
            let host_disp = if host.trim().is_empty() { "127.0.0.1" } else { host.trim() };

            if io_err.kind() == ErrorKind::ConnectionRefused
                || matches!(os_code, Some(10061) | Some(111))
            {
                return format!(
                    "无法连接到 MySQL 服务器（{}:{} 拒绝连接），请检查 MySQL 服务是否已启动或端口是否正确。",
                    host_disp, port
                );
            }
            if io_err.kind() == ErrorKind::TimedOut || matches!(os_code, Some(10060) | Some(110)) {
                return format!(
                    "连接 MySQL 服务器超时（{}:{}），请检查网络连通性、IP 地址或防火墙设置。",
                    host_disp, port
                );
            }
            if matches!(
                io_err.kind(),
                ErrorKind::ConnectionReset
                    | ErrorKind::BrokenPipe
                    | ErrorKind::UnexpectedEof
                    | ErrorKind::ConnectionAborted
            ) || matches!(os_code, Some(10054) | Some(10053) | Some(32) | Some(104))
            {
                return "连接被服务器意外中断，请检查网络稳定性或 MySQL 服务状态。".to_string();
            }

            translate_connection_error_from_raw(&raw, None, host, port, user, database)
        }
        _ => translate_connection_error_from_raw(&raw, None, host, port, user, database),
    }
}

/// 基于连接错误原始信息与可选服务端错误码翻译为中文（也便于纯字符串单元测试）
pub fn translate_connection_error_from_raw(
    raw: &str,
    explicit_code: Option<u16>,
    host: &str,
    port: u16,
    user: &str,
    database: Option<&str>,
) -> String {
    let host_disp = if host.trim().is_empty() { "127.0.0.1" } else { host.trim() };
    let user_disp = if user.trim().is_empty() { "root" } else { user.trim() };
    let lower = raw.to_ascii_lowercase();
    let code = explicit_code.or_else(|| extract_mysql_error_code(raw));

    // 1. 优先匹配明确的 MySQL 服务端握手/权限错误码
    if code == Some(1044)
        || (lower.contains("access denied for user") && lower.contains(" to database "))
    {
        let db_name = database
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| extract_single_quoted_subject(raw, "to database "));
        return if let Some(db) = db_name {
            format!(
                "权限不足：用户 \"{}\" 无权访问目标数据库 \"{}\"。",
                user_disp, db
            )
        } else {
            format!("权限不足：用户 \"{}\" 无权访问目标数据库。", user_disp)
        };
    }

    if code == Some(1045) || lower.contains("access denied for user") {
        let actual_user = extract_single_quoted_subject(raw, "Access denied for user ")
            .unwrap_or_else(|| user_disp.to_string());
        return format!(
            "认证失败：用户名 \"{}\" 或密码错误，请核对后重试。",
            actual_user
        );
    }

    if code == Some(1049) || lower.contains("unknown database") {
        let db_name = database
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| extract_single_quoted_subject(raw, "Unknown database "))
            .unwrap_or_else(|| "未知".to_string());
        return format!(
            "数据库 \"{}\" 不存在，请检查默认数据库名称或留空后再连。",
            db_name
        );
    }

    if code == Some(1130) || lower.contains("not allowed to connect to this mysql server") {
        return "当前主机不被允许连接该 MySQL 服务器，请在服务端为该用户开启远程访问权限（Host 设为 '%'）。".to_string();
    }

    if code == Some(1040) || lower.contains("too many connections") {
        return "MySQL 服务器连接数已满（Too many connections），请稍后再试或释放空闲连接。".to_string();
    }

    if matches!(code, Some(1251) | Some(2059))
        || lower.contains("caching_sha2_password")
        || lower.contains("mysql_native_password")
        || lower.contains("mysql_old_password")
        || lower.contains("auth_gssapi_client")
        || lower.contains("authentication plugin")
        || lower.contains("authentication protocol")
        || lower.contains("cleartext")
        || lower.contains("ssl")
        || lower.contains("tls")
        || lower.contains("handshake")
    {
        return "认证方式或 SSL/TLS 握手不兼容，请检查 MySQL 用户认证插件（如 caching_sha2_password）与 SSL 配置。".to_string();
    }

    // 2. TCP / OS / DNS 网络层错误匹配
    if lower.contains("10061")
        || lower.contains("os error 111")
        || lower.contains("connectionrefused")
        || lower.contains("connection refused")
        || lower.contains("actively refused")
    {
        return format!(
            "无法连接到 MySQL 服务器（{}:{} 拒绝连接），请检查 MySQL 服务是否已启动或端口是否正确。",
            host_disp, port
        );
    }

    if lower.contains("10060")
        || lower.contains("timedout")
        || lower.contains("timed out")
        || lower.contains("timeout")
    {
        return format!(
            "连接 MySQL 服务器超时（{}:{}），请检查网络连通性、IP 地址或防火墙设置。",
            host_disp, port
        );
    }

    if code == Some(2005)
        || lower.contains("failed to lookup address")
        || lower.contains("no such host")
        || lower.contains("name or service not known")
        || lower.contains("nodename nor servname")
        || lower.contains("unknown host")
        || lower.contains("11001")
    {
        return format!(
            "无法解析主机地址 \"{}\"，请检查主机名或 IP 是否拼写正确。",
            host_disp
        );
    }

    if code == Some(2013)
        || lower.contains("connectionreset")
        || lower.contains("connection reset")
        || lower.contains("brokenpipe")
        || lower.contains("broken pipe")
        || lower.contains("unexpectedeof")
        || lower.contains("unexpected eof")
        || lower.contains("lost connection")
        || lower.contains("closed the connection")
        || lower.contains("connection to the server is closed")
        || lower.contains("connection aborted")
        || lower.contains("10054")
    {
        return "连接被服务器意外中断，请检查网络稳定性或 MySQL 服务状态。".to_string();
    }

    // 3. 中文兜底翻译（绝不直接裸露纯英文堆栈）
    let compact_raw = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let brief = if lower.contains("url") || lower.contains("invalid") {
        "连接参数格式无效"
    } else if lower.contains("packet") || lower.contains("protocol") {
        "MySQL 通信协议交互异常"
    } else {
        "无法建立或维持数据库会话"
    };
    format!("连接数据库失败：{}（原始信息：{}）", brief, compact_raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db_manager::ColumnMeta;
    use std::collections::HashMap;

    fn mock_metadata() -> SchemaMetadata {
        let mut tables = HashMap::new();
        tables.insert(
            "school".to_string(),
            vec!["students".to_string(), "scores".to_string()],
        );
        let mut columns = HashMap::new();
        columns.insert(
            "school.students".to_string(),
            vec![
                ColumnMeta {
                    name: "id".to_string(),
                    data_type: "bigint".to_string(),
                    column_type: "bigint".to_string(),
                    is_nullable: false,
                    column_key: "PRI".to_string(),
                    ..Default::default()
                },
                ColumnMeta {
                    name: "student_name".to_string(),
                    data_type: "varchar".to_string(),
                    column_type: "varchar(64)".to_string(),
                    is_nullable: false,
                    column_key: "".to_string(),
                    ..Default::default()
                },
                ColumnMeta {
                    name: "age".to_string(),
                    data_type: "int".to_string(),
                    column_type: "int".to_string(),
                    is_nullable: true,
                    column_key: "".to_string(),
                    ..Default::default()
                },
            ],
        );
        SchemaMetadata {
            databases: vec!["school".to_string(), "test_db".to_string()],
            tables,
            columns,
            ..Default::default()
        }
    }

    #[test]
    fn test_precheck_chinese_punctuation_quotes_parens_and_typos() {
        // 中文全角标点预检（保留单引号内部中文逗号）
        let d1 = precheck_sql("SELECT id，'你好，世界' FROM students；", true).unwrap();
        assert_eq!(d1.source, "precheck");
        assert_eq!(
            d1.fixed_sql.as_deref(),
            Some("SELECT id,'你好，世界' FROM students;")
        );

        // 开关关闭时跳过预检
        assert!(precheck_sql("SELECT id，name FROM students；", false).is_none());

        // 未闭合引号
        let d2 = precheck_sql("SELECT 'abc FROM students", true).unwrap();
        assert!(d2.title.contains("未闭合的引号"));
        assert_eq!(d2.fixed_sql.as_deref(), Some("SELECT 'abc FROM students'"));

        // 未闭合括号
        let d3 = precheck_sql("SELECT COUNT(* FROM students", true).unwrap();
        assert!(d3.title.contains("未闭合的左括号"));

        // 关键字拼写纠错
        let d4 = precheck_sql("SELCET id FORM students WEHRE id = 1", true).unwrap();
        assert_eq!(
            d4.fixed_sql.as_deref(),
            Some("SELECT id FROM students WHERE id = 1")
        );
    }

    #[test]
    fn test_1054_1146_1049_fuzzy_guess_and_fixed_sql() {
        let meta = mock_metadata();

        // 1054 别名.字段模糊猜词
        let d1054 = diagnose_mysql_error(
            "ERROR 1054 (42S22): Unknown column 's.studnt_name' in 'field list'",
            "SELECT s.studnt_name FROM students s",
            &meta,
            Some("school"),
        );
        assert_eq!(d1054.code, Some(1054));
        assert_eq!(
            d1054.fixed_sql.as_deref(),
            Some("SELECT s.student_name FROM students s")
        );

        // 1146 表名模糊猜词
        let d1146 = diagnose_mysql_error(
            "ERROR 1146 (42S02): Table 'school.studnts' doesn't exist",
            "SELECT * FROM studnts",
            &meta,
            Some("school"),
        );
        assert_eq!(d1146.code, Some(1146));
        assert_eq!(d1146.fixed_sql.as_deref(), Some("SELECT * FROM students"));

        // 1049 数据库名模糊猜词
        let d1049 = diagnose_mysql_error(
            "ERROR 1049 (42000): Unknown database 'schol'",
            "USE schol",
            &meta,
            None,
        );
        assert_eq!(d1049.code, Some(1049));
        assert_eq!(d1049.fixed_sql.as_deref(), Some("USE school"));
    }

    #[test]
    fn test_all_15_plus_mysql_error_codes_coverage() {
        let meta = mock_metadata();
        let cases = [
            (1064, "ERROR 1064 (42000): You have an error in your SQL syntax near 'FROM'"),
            (1054, "ERROR 1054 (42S22): Unknown column 'x' in 'field list'"),
            (1146, "ERROR 1146 (42S02): Table 'school.none' doesn't exist"),
            (1049, "ERROR 1049 (42000): Unknown database 'none'"),
            (1045, "ERROR 1045 (28000): Access denied for user 'root'@'localhost'"),
            (1062, "ERROR 1062 (23000): Duplicate entry '1' for key 'PRIMARY'"),
            (1451, "ERROR 1451 (23000): Cannot delete or update a parent row"),
            (1452, "ERROR 1452 (23000): Cannot add or update a child row"),
            (1364, "ERROR 1364 (HY000): Field 'name' doesn't have a default value"),
            (1366, "ERROR 1366 (HY000): Incorrect integer value: 'abc'"),
            (1406, "ERROR 1406 (22001): Data too long for column 'name'"),
            (1048, "ERROR 1048 (23000): Column 'name' cannot be null"),
            (1242, "ERROR 1242 (21000): Subquery returns more than 1 row"),
            (1052, "ERROR 1052 (23000): Column 'id' in field list is ambiguous"),
            (1205, "ERROR 1205 (HY000): Lock wait timeout exceeded"),
            (1213, "ERROR 1213 (40001): Deadlock found when trying to get lock"),
            (1317, "ERROR 1317 (70100): Query execution was interrupted"),
            (2003, "ERROR 2003 (HY000): Can't connect to MySQL server"),
        ];

        for (expected_code, msg) in cases {
            let diag = diagnose_mysql_error(msg, "SELECT 1", &meta, Some("school"));
            assert_eq!(diag.code, Some(expected_code));
            assert!(!diag.title.is_empty());
            assert!(!diag.explanation.is_empty());
            assert!(!diag.suggestion.is_empty());
        }
    }

    #[test]
    fn test_mysql_async_sqlstate_42s22_1054_extraction_and_translation() {
        let mut tables = HashMap::new();
        tables.insert("school".to_string(), vec!["student".to_string()]);
        let mut columns = HashMap::new();
        columns.insert(
            "school.student".to_string(),
            vec![
                ColumnMeta {
                    name: "sno".to_string(),
                    data_type: "varchar".to_string(),
                    column_type: "varchar(20)".to_string(),
                    is_nullable: false,
                    column_key: "PRI".to_string(),
                    ..Default::default()
                },
                ColumnMeta {
                    name: "name".to_string(),
                    data_type: "varchar".to_string(),
                    column_type: "varchar(50)".to_string(),
                    is_nullable: false,
                    column_key: "".to_string(),
                    ..Default::default()
                },
                ColumnMeta {
                    name: "class_name".to_string(),
                    data_type: "varchar".to_string(),
                    column_type: "varchar(50)".to_string(),
                    is_nullable: true,
                    column_key: "".to_string(),
                    ..Default::default()
                },
            ],
        );
        let meta = SchemaMetadata {
            databases: vec!["school".to_string()],
            tables,
            columns,
            ..Default::default()
        };

        let raw = "Server error: `ERROR 42S22 (1054): Unknown column 'class_nmae' in 'field list'`";
        let diag = diagnose_mysql_error(
            raw,
            "SELECT sno, class_nmae FROM student",
            &meta,
            Some("school"),
        );

        assert_eq!(diag.code, Some(1054), "绝不能误取 SQLSTATE 42S22 中的 42");
        assert!(
            diag.explanation.contains("查询字段列表（field list）")
                && diag.explanation.contains("class_nmae"),
            "实际翻译: {}",
            diag.explanation
        );
        assert_eq!(
            diag.fixed_sql.as_deref(),
            Some("SELECT sno, class_name FROM student")
        );
    }

    #[test]
    fn test_translate_connection_error_scenarios() {
        // 1. 连接被拒 (Windows 10061 / ConnectionRefused)
        let refused_io = mysql_async::Error::Io(mysql_async::IoError::Io(
            std::io::Error::from_raw_os_error(10061),
        ));
        let msg_refused = translate_connection_error(&refused_io, "127.0.0.1", 3307, "root", None);
        assert!(msg_refused.contains("127.0.0.1:3307 拒绝连接"));
        assert!(msg_refused.contains("MySQL 服务是否已启动"));

        // 2. 连接超时 (TimedOut)
        let timeout_io = mysql_async::Error::Io(mysql_async::IoError::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "connection timed out",
        )));
        let msg_timeout =
            translate_connection_error(&timeout_io, "10.0.0.5", 3306, "root", None);
        assert!(msg_timeout.contains("连接 MySQL 服务器超时（10.0.0.5:3306）"));
        assert!(msg_timeout.contains("防火墙"));

        // 3. DNS 解析失败
        let msg_dns = translate_connection_error_from_raw(
            "Io error: failed to lookup address information: No such host is known. (os error 11001)",
            None,
            "bad.mysql.local",
            3306,
            "root",
            None,
        );
        assert!(msg_dns.contains("无法解析主机地址 \"bad.mysql.local\""));

        // 4. 1045 密码错误
        let msg_1045 = translate_connection_error_from_raw(
            "ERROR 28000 (1045): Access denied for user 'student'@'localhost' (using password: YES)",
            Some(1045),
            "127.0.0.1",
            3306,
            "student",
            None,
        );
        assert!(msg_1045.contains("认证失败"));
        assert!(msg_1045.contains("student"));
        assert!(msg_1045.contains("密码错误"));

        // 5. 1049 未知数据库
        let msg_1049 = translate_connection_error_from_raw(
            "ERROR 42000 (1049): Unknown database 'missing_db'",
            Some(1049),
            "127.0.0.1",
            3306,
            "root",
            Some("missing_db"),
        );
        assert!(msg_1049.contains("数据库 \"missing_db\" 不存在"));

        // 6. 1130 禁止远程连接
        let msg_1130 = translate_connection_error_from_raw(
            "ERROR HY000 (1130): Host '192.168.1.10' is not allowed to connect to this MySQL server",
            Some(1130),
            "192.168.1.20",
            3306,
            "root",
            None,
        );
        assert!(msg_1130.contains("不被允许连接该 MySQL 服务器"));
        assert!(msg_1130.contains("Host 设为 '%'"));

        // 7. 补充验证 1040 / 2013 / 1251 / 兜底
        let msg_1040 = translate_connection_error_from_raw(
            "ERROR 08004 (1040): Too many connections",
            Some(1040),
            "127.0.0.1",
            3306,
            "root",
            None,
        );
        assert!(msg_1040.contains("连接数已满"));

        let msg_ssl = translate_connection_error_from_raw(
            "Authentication plugin 'caching_sha2_password' cannot be loaded / SSL handshake failed",
            Some(2059),
            "127.0.0.1",
            3306,
            "root",
            None,
        );
        assert!(msg_ssl.contains("认证方式或 SSL/TLS 握手不兼容"));

        let msg_fallback = translate_connection_error_from_raw(
            "some strange driver failure",
            None,
            "127.0.0.1",
            3306,
            "root",
            None,
        );
        assert!(msg_fallback.starts_with("连接数据库失败："));
        assert!(msg_fallback.contains("原始信息：some strange driver failure"));
    }

    #[test]
    fn test_local_infile_3948_1290_permissions_and_service_refused() {
        let meta = mock_metadata();

        let d_no_handler = diagnose_mysql_error(
            "Driver error: 'LOCAL INFILE error: Can't handle local infile request. Handler is not specified.'",
            "LOAD DATA LOCAL INFILE 'a.csv' INTO TABLE t",
            &meta,
            Some("school"),
        );
        assert!(d_no_handler.title.contains("LOCAL INFILE"));
        assert!(d_no_handler.explanation.contains("处理器"));

        let d_3948 = diagnose_mysql_error(
            "Server error: 'ERROR 42000 (3948): Loading local data is disabled; this must be enabled on both the client and server sides'",
            "LOAD DATA LOCAL INFILE 'a.csv' INTO TABLE t",
            &meta,
            Some("school"),
        );
        assert_eq!(d_3948.code, Some(3948));
        assert!(d_3948.actions.iter().any(|a| a.id == "enable_local_infile"));

        let d_1148 = diagnose_mysql_error(
            "ERROR 1148 (42000): The used command is not allowed with this MySQL version",
            "LOAD DATA LOCAL INFILE 'a.csv' INTO TABLE t",
            &meta,
            Some("school"),
        );
        assert_eq!(d_1148.code, Some(1148));
        assert!(d_1148.actions.iter().any(|a| a.id == "enable_local_infile"));

        let d_1290 = diagnose_mysql_error(
            "ERROR 1290 (HY000): The MySQL server is running with the --secure-file-priv option",
            "LOAD DATA INFILE '/tmp/a.csv' INTO TABLE t",
            &meta,
            Some("school"),
        );
        assert_eq!(d_1290.code, Some(1290));
        assert!(d_1290.explanation.contains("secure_file_priv"));

        let d_1044 = diagnose_mysql_error(
            "ERROR 1044 (42000): Access denied for user 'u'@'%' to database 'prod'",
            "USE prod",
            &meta,
            None,
        );
        assert_eq!(d_1044.code, Some(1044));

        let d_1142 = diagnose_mysql_error(
            "ERROR 1142 (42000): DELETE command denied to user 'u'@'%'",
            "DELETE FROM t",
            &meta,
            Some("school"),
        );
        assert_eq!(d_1142.code, Some(1142));

        let d_1227 = diagnose_mysql_error(
            "ERROR 1227 (42000): Access denied; you need (at least one of) the SUPER privilege",
            "SET GLOBAL local_infile = ON",
            &meta,
            Some("school"),
        );
        assert_eq!(d_1227.code, Some(1227));

        let d_2003 = diagnose_mysql_error(
            "ERROR 2003 (HY000): Can't connect to MySQL server on '127.0.0.1:3306' (10061)",
            "SELECT 1",
            &meta,
            Some("school"),
        );
        assert_eq!(d_2003.code, Some(2003));
        assert!(d_2003.actions.iter().any(|a| a.id == "detect_start_mysql"));
    }
}
