use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use serde::Serialize;

use crate::analyzer::{analyze_statement, StatementKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SplitQuoteState {
    Normal,
    SingleQuote,
    DoubleQuote,
    Backtick,
    LineComment,
    BlockComment,
}

/// 增量流式 .sql 切分状态机：支持跨任意流式缓冲分块、动态 `DELIMITER` 指令、引号与注释内分隔符忽略
pub struct StreamingSqlSplitter {
    delimiter: String,
    buf: String,
    state: SplitQuoteState,
    escaped: bool,
    bom_checked: bool,
}

impl Default for StreamingSqlSplitter {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamingSqlSplitter {
    pub fn new() -> Self {
        Self {
            delimiter: ";".to_string(),
            buf: String::new(),
            state: SplitQuoteState::Normal,
            escaped: false,
            bom_checked: false,
        }
    }

    pub fn push_chunk(&mut self, chunk: &str) -> Vec<String> {
        let mut s = chunk;
        if !self.bom_checked {
            self.bom_checked = true;
            s = s.strip_prefix('\u{FEFF}').unwrap_or(s);
        }
        self.buf.push_str(s);
        self.drain_complete_statements()
    }

    pub fn buffered_len(&self) -> usize {
        self.buf.len()
    }

    fn has_executable_sql_content(stmt: &str) -> bool {
        let mut s = stmt.trim();
        loop {
            s = s.trim_start();
            if s.starts_with("--") || s.starts_with('#') {
                match s.find('\n') {
                    Some(pos) => {
                        s = &s[pos + 1..];
                        continue;
                    }
                    None => return false,
                }
            }
            if s.starts_with("/*") && !s.starts_with("/*!") {
                if let Some(end_rel) = s[2..].find("*/") {
                    s = &s[2 + end_rel + 2..];
                    continue;
                }
                return false;
            }
            return !s.is_empty();
        }
    }

    pub fn finish(&mut self) -> Vec<String> {
        let mut out = self.drain_complete_statements();
        let rem = self.buf.trim().to_string();
        self.buf.clear();
        if !rem.is_empty()
            && Self::try_parse_delimiter_directive(&rem).is_none()
            && Self::has_executable_sql_content(&rem)
        {
            out.push(rem);
        }
        out
    }

    fn try_parse_delimiter_directive(line: &str) -> Option<String> {
        let trimmed = line.trim();
        let prefix = trimmed.get(..9)?;
        if !prefix.eq_ignore_ascii_case("DELIMITER") {
            return None;
        }
        let rest = trimmed.get(9..)?;
        if !rest.chars().next().is_some_and(|c| c.is_whitespace()) {
            return None;
        }
        let delim = rest.split_whitespace().next()?.trim();
        if delim.is_empty() {
            None
        } else {
            Some(delim.to_string())
        }
    }

    fn drain_complete_statements(&mut self) -> Vec<String> {
        let mut out = Vec::new();
        loop {
            let mut extracted: Option<(usize, String, bool)> = None;
            let bytes = self.buf.as_bytes();
            let len = bytes.len();
            let delim_bytes = self.delimiter.as_bytes();
            let dlen = delim_bytes.len();

            let mut i = 0usize;
            let mut state = SplitQuoteState::Normal;
            let mut escaped = false;
            let mut at_line_start = true;

            while i < len {
                let b = bytes[i];
                match state {
                    SplitQuoteState::Normal => {
                        if at_line_start {
                            let mut ws_end = i;
                            while ws_end < len && (bytes[ws_end] == b' ' || bytes[ws_end] == b'\t') {
                                ws_end += 1;
                            }
                            if let Some(prefix) = self.buf.get(ws_end..ws_end.saturating_add(9)) {
                                if prefix.eq_ignore_ascii_case("DELIMITER") {
                                    if let Some(nl_rel) = self.buf[ws_end..].find('\n') {
                                        let line_end = ws_end + nl_rel;
                                        let line_str = self.buf[ws_end..line_end].trim_end_matches('\r');
                                        if let Some(new_delim) = Self::try_parse_delimiter_directive(line_str) {
                                            let pre_stmt = self.buf[..i].trim().to_string();
                                            extracted = Some((line_end + 1, pre_stmt, true));
                                            self.delimiter = new_delim;
                                            break;
                                        }
                                    } else {
                                        break;
                                    }
                                }
                            }
                        }

                        if b == b'\n' {
                            at_line_start = true;
                            i += 1;
                            continue;
                        }
                        if !b.is_ascii_whitespace() {
                            at_line_start = false;
                        }

                        if b == b'\'' {
                            state = SplitQuoteState::SingleQuote;
                            escaped = false;
                            i += 1;
                            continue;
                        }
                        if b == b'"' {
                            state = SplitQuoteState::DoubleQuote;
                            escaped = false;
                            i += 1;
                            continue;
                        }
                        if b == b'`' {
                            state = SplitQuoteState::Backtick;
                            i += 1;
                            continue;
                        }
                        if b == b'#' {
                            state = SplitQuoteState::LineComment;
                            i += 1;
                            continue;
                        }
                        if b == b'-' && i + 2 < len && bytes[i + 1] == b'-' && bytes[i + 2].is_ascii_whitespace() {
                            state = SplitQuoteState::LineComment;
                            i += 2;
                            continue;
                        }
                        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
                            state = SplitQuoteState::BlockComment;
                            i += 2;
                            continue;
                        }

                        if dlen > 0 && i + dlen <= len && &bytes[i..i + dlen] == delim_bytes {
                            let stmt = self.buf[..i].trim().to_string();
                            extracted = Some((i + dlen, stmt, false));
                            break;
                        }

                        i += 1;
                    }
                    SplitQuoteState::SingleQuote => {
                        if escaped {
                            escaped = false;
                        } else if b == b'\\' {
                            escaped = true;
                        } else if b == b'\'' {
                            if i + 1 < len && bytes[i + 1] == b'\'' {
                                i += 2;
                                continue;
                            }
                            state = SplitQuoteState::Normal;
                        }
                        i += 1;
                    }
                    SplitQuoteState::DoubleQuote => {
                        if escaped {
                            escaped = false;
                        } else if b == b'\\' {
                            escaped = true;
                        } else if b == b'"' {
                            if i + 1 < len && bytes[i + 1] == b'"' {
                                i += 2;
                                continue;
                            }
                            state = SplitQuoteState::Normal;
                        }
                        i += 1;
                    }
                    SplitQuoteState::Backtick => {
                        if b == b'`' {
                            if i + 1 < len && bytes[i + 1] == b'`' {
                                i += 2;
                                continue;
                            }
                            state = SplitQuoteState::Normal;
                        }
                        i += 1;
                    }
                    SplitQuoteState::LineComment => {
                        if b == b'\n' {
                            state = SplitQuoteState::Normal;
                            at_line_start = true;
                        }
                        i += 1;
                    }
                    SplitQuoteState::BlockComment => {
                        if b == b'*' && i + 1 < len && bytes[i + 1] == b'/' {
                            state = SplitQuoteState::Normal;
                            i += 2;
                            continue;
                        }
                        i += 1;
                    }
                }
            }

            self.state = state;
            self.escaped = escaped;

            match extracted {
                Some((consume_until, stmt, _was_delim)) => {
                    self.buf.drain(..consume_until);
                    if !stmt.is_empty() && Self::has_executable_sql_content(&stmt) {
                        out.push(stmt);
                    }
                }
                None => break,
            }
        }
        out
    }
}

pub fn utf8_valid_prefix_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(e) => e.valid_up_to(),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlImportPreflight {
    pub file_name: String,
    pub file_size_bytes: u64,
    pub statement_count: usize,
    pub has_ddl: bool,
    pub has_dangerous: bool,
    pub sample_ddl_preview: Option<String>,
    pub sample_danger_preview: Option<String>,
}

/// 流式扫描 .sql 文件，统计语句数并识别是否包含 DDL / 高危语句（不把整文件加载到内存）
pub fn inspect_sql_file_preflight(path: &Path) -> Result<SqlImportPreflight, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("无法读取文件信息：{}", e))?;
    let file_size_bytes = meta.len();
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("script.sql")
        .to_string();

    let file = File::open(path).map_err(|e| format!("打开 SQL 文件失败：{}", e))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut splitter = StreamingSqlSplitter::new();
    let mut raw_buf = [0u8; 64 * 1024];
    let mut utf8_carry: Vec<u8> = Vec::new();

    let mut statement_count = 0usize;
    let mut has_ddl = false;
    let mut has_dangerous = false;
    let mut sample_ddl_preview: Option<String> = None;
    let mut sample_danger_preview: Option<String> = None;

    loop {
        let n = reader
            .read(&mut raw_buf)
            .map_err(|e| format!("读取 .sql 文件失败：{}", e))?;
        let is_eof = n == 0;
        let mut stmts = Vec::new();
        if !is_eof {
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
            statement_count += 1;
            if let Ok(analyzed) = analyze_statement(&stmt) {
                if matches!(analyzed.kind, StatementKind::IrreversibleDdl) {
                    has_ddl = true;
                    if sample_ddl_preview.is_none() {
                        sample_ddl_preview = Some(stmt.chars().take(120).collect());
                    }
                }
                if !analyzed.dangerous_ops.is_empty() {
                    has_dangerous = true;
                    if sample_danger_preview.is_none() {
                        sample_danger_preview = Some(stmt.chars().take(120).collect());
                    }
                }
            }
        }

        if is_eof {
            break;
        }
    }

    Ok(SqlImportPreflight {
        file_name,
        file_size_bytes,
        statement_count,
        has_ddl,
        has_dangerous,
        sample_ddl_preview,
        sample_danger_preview,
    })
}
