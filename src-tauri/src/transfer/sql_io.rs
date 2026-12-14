use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;

use mysql_async::Value;

use crate::db_manager::escape_mysql_ident;

/// 转义 MySQL 字符串字面量（严格处理 `\0`、`'`、`\`、`\r`、`\n`、`\x1a`）
pub fn escape_sql_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        match ch {
            '\0' => out.push_str("\\0"),
            '\'' => out.push_str("\\'"),
            '\\' => out.push_str("\\\\"),
            '\r' => out.push_str("\\r"),
            '\n' => out.push_str("\\n"),
            '\x1a' => out.push_str("\\Z"),
            _ => out.push(ch),
        }
    }
    out.push('\'');
    out
}

pub fn is_ascii_sql_number(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() {
        return false;
    }
    let mut i = 0;
    if b[0] == b'-' || b[0] == b'+' {
        i += 1;
        if i >= b.len() {
            return false;
        }
    }
    let mut seen_digit = false;
    let mut seen_dot = false;
    while i < b.len() {
        let c = b[i];
        if c.is_ascii_digit() {
            seen_digit = true;
        } else if c == b'.' && !seen_dot {
            seen_dot = true;
        } else {
            return false;
        }
        i += 1;
    }
    seen_digit
}

pub fn bytes_to_hex_literal(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return "X''".to_string();
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(2 + bytes.len() * 2);
    out.push_str("0x");
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// 将 `mysql_async::Value` 格式化为保真 SQL 字面量
pub fn format_mysql_value_to_sql(val: &Value, is_binary: bool, is_numeric: bool) -> String {
    match val {
        Value::NULL => "NULL".to_string(),
        Value::Int(i) => i.to_string(),
        Value::UInt(u) => u.to_string(),
        Value::Float(f) => {
            if f.is_finite() {
                f.to_string()
            } else {
                "NULL".to_string()
            }
        }
        Value::Double(d) => {
            if d.is_finite() {
                d.to_string()
            } else {
                "NULL".to_string()
            }
        }
        Value::Date(y, m, d, h, min, s, us) => {
            if *us > 0 {
                format!("'{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:06}'", y, m, d, h, min, s, us)
            } else {
                format!("'{:04}-{:02}-{:02} {:02}:{:02}:{:02}'", y, m, d, h, min, s)
            }
        }
        Value::Time(neg, days, h, m, s, us) => {
            let total_hours = (*days as u64) * 24 + (*h as u64);
            let sign = if *neg { "-" } else { "" };
            if *us > 0 {
                format!("'{}{:02}:{:02}:{:02}.{:06}'", sign, total_hours, m, s, us)
            } else {
                format!("'{}{:02}:{:02}:{:02}'", sign, total_hours, m, s)
            }
        }
        Value::Bytes(bytes) => {
            if is_binary {
                return bytes_to_hex_literal(bytes);
            }
            match std::str::from_utf8(bytes) {
                Ok(text) => {
                    if is_numeric && is_ascii_sql_number(text) {
                        text.to_string()
                    } else {
                        escape_sql_string(text)
                    }
                }
                Err(_) => bytes_to_hex_literal(bytes),
            }
        }
    }
}

pub fn create_utf8_sql_writer(path: &Path) -> Result<BufWriter<File>, String> {
    let file = File::create(path).map_err(|e| format!("创建导出文件失败（{}）：{}", path.display(), e))?;
    let mut writer = BufWriter::with_capacity(64 * 1024, file);
    writeln!(writer, "-- CueSQL SQL Export (UTF-8 without BOM)")
        .map_err(|e| format!("写入 SQL 文件头失败：{}", e))?;
    writeln!(writer, "SET NAMES utf8mb4;")
        .map_err(|e| format!("写入 SQL 文件头失败：{}", e))?;
    writeln!(writer, "SET FOREIGN_KEY_CHECKS = 0;")
        .map_err(|e| format!("写入 SQL 文件头失败：{}", e))?;
    writeln!(writer).map_err(|e| format!("写入 SQL 文件头失败：{}", e))?;
    Ok(writer)
}

pub fn write_sql_footer(writer: &mut BufWriter<File>) -> Result<(), String> {
    writeln!(writer).map_err(|e| format!("写入 SQL 文件尾失败：{}", e))?;
    writeln!(writer, "SET FOREIGN_KEY_CHECKS = 1;")
        .map_err(|e| format!("写入 SQL 文件尾失败：{}", e))?;
    writer.flush().map_err(|e| format!("刷新导出文件缓冲失败：{}", e))?;
    Ok(())
}

pub fn write_database_header(writer: &mut BufWriter<File>, database: &str) -> Result<(), String> {
    let db_ident = escape_mysql_ident(database);
    writeln!(
        writer,
        "CREATE DATABASE IF NOT EXISTS {} DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;",
        db_ident
    )
    .map_err(|e| format!("写入建库语句失败：{}", e))?;
    writeln!(writer, "USE {};", db_ident).map_err(|e| format!("写入 USE 语句失败：{}", e))?;
    writeln!(writer).map_err(|e| format!("写入 SQL 失败：{}", e))?;
    Ok(())
}

pub fn write_table_ddl(
    writer: &mut BufWriter<File>,
    table: &str,
    is_view: bool,
    drop_if_exists: bool,
    create_sql: &str,
) -> Result<(), String> {
    let tbl_ident = escape_mysql_ident(table);
    writeln!(writer, "-- ----------------------------").map_err(|e| format!("写入 SQL 失败：{}", e))?;
    writeln!(
        writer,
        "-- {} structure for {}",
        if is_view { "View" } else { "Table" },
        tbl_ident
    )
    .map_err(|e| format!("写入 SQL 失败：{}", e))?;
    writeln!(writer, "-- ----------------------------").map_err(|e| format!("写入 SQL 失败：{}", e))?;
    if drop_if_exists {
        if is_view {
            writeln!(writer, "DROP VIEW IF EXISTS {};", tbl_ident)
                .map_err(|e| format!("写入 DROP VIEW 失败：{}", e))?;
        } else {
            writeln!(writer, "DROP TABLE IF EXISTS {};", tbl_ident)
                .map_err(|e| format!("写入 DROP TABLE 失败：{}", e))?;
        }
    }
    let clean_ddl = create_sql.trim().trim_end_matches(';');
    writeln!(writer, "{};", clean_ddl).map_err(|e| format!("写入建表语句失败：{}", e))?;
    writeln!(writer).map_err(|e| format!("写入 SQL 失败：{}", e))?;
    Ok(())
}

pub fn write_insert_batch(
    writer: &mut BufWriter<File>,
    table: &str,
    col_names: &[String],
    rows_sql: &[Vec<String>],
) -> Result<(), String> {
    if rows_sql.is_empty() || col_names.is_empty() {
        return Ok(());
    }
    let tbl_ident = escape_mysql_ident(table);
    let cols_joined = col_names
        .iter()
        .map(|c| escape_mysql_ident(c))
        .collect::<Vec<_>>()
        .join(", ");
    write!(writer, "INSERT INTO {} ({}) VALUES", tbl_ident, cols_joined)
        .map_err(|e| format!("写入 INSERT 语句失败：{}", e))?;
    for (idx, row) in rows_sql.iter().enumerate() {
        if idx > 0 {
            write!(writer, ",").map_err(|e| format!("写入 INSERT 语句失败：{}", e))?;
        }
        write!(writer, "\n({})", row.join(", "))
            .map_err(|e| format!("写入 INSERT 语句失败：{}", e))?;
    }
    writeln!(writer, ";").map_err(|e| format!("写入 INSERT 语句失败：{}", e))?;
    Ok(())
}
