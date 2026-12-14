use std::collections::HashSet;
use std::path::Path;

use mysql_async::Value;
use rust_xlsxwriter::{Format, Workbook, Worksheet};
use serde::Deserialize;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportCellInput {
    pub kind: String, // "null" | "text" | "blob"
    pub value: String,
}

fn format_blob_bytes(len: usize) -> String {
    if len < 1024 {
        format!("{} B", len)
    } else if len < 1024 * 1024 {
        format!("{:.1} KB", len as f64 / 1024.0)
    } else {
        format!("{:.2} MB", len as f64 / (1024.0 * 1024.0))
    }
}

pub const XLSX_MAX_ROWS: u32 = 1_048_576;
pub const XLSX_MAX_CELL_CHARS: usize = 32_767;
const SHEET_MAX_CHARS: usize = 31;
const WIDTH_SAMPLE_ROWS: usize = 300;

#[derive(Debug, Clone, Default)]
pub struct XlsxSheetStats {
    pub rows_written: u64,
    pub row_limit_hit: bool,
    pub cell_truncated: bool,
}

/// 清洗 Excel Sheet 名称（剔除 `\ / ? * [ ] :`、截断至 31 字符并做重名去重）
pub fn sanitize_sheet_name(raw: &str, used: &mut HashSet<String>) -> String {
    let mut cleaned: String = raw
        .chars()
        .filter(|&c| !matches!(c, '\\' | '/' | '?' | '*' | '[' | ']' | ':'))
        .collect();
    cleaned = cleaned.trim_matches('\'').trim().to_string();
    if cleaned.is_empty() {
        cleaned = "Sheet".to_string();
    }

    let base: String = cleaned.chars().take(SHEET_MAX_CHARS).collect();
    let mut candidate = base.clone();
    let mut idx = 2usize;
    while used.contains(&candidate.to_lowercase()) {
        let suffix = format!("_{}", idx);
        let max_prefix_chars = SHEET_MAX_CHARS.saturating_sub(suffix.chars().count());
        let prefix: String = base.chars().take(max_prefix_chars).collect();
        candidate = format!("{}{}", prefix, suffix);
        idx += 1;
    }
    used.insert(candidate.to_lowercase());
    candidate
}

/// 统计十进制数字串的有效数字位数（用于判断 Excel 15 位精度上限）
pub fn count_significant_digits(s: &str) -> usize {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let mut digits = 0usize;
    let mut started = false;
    for ch in trimmed.chars() {
        if ch == '-' || ch == '+' || ch == '.' {
            continue;
        }
        if !ch.is_ascii_digit() {
            return usize::MAX;
        }
        if !started {
            if ch == '0' {
                continue;
            }
            started = true;
        }
        digits += 1;
    }
    if started {
        digits
    } else {
        1
    }
}

/// 判断字符串是否适合安全写入 Excel 数值类型（不超过 15 位有效数字且不触发公式/精度丢失）
pub fn parse_safe_xlsx_number(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    if t.starts_with('=') || t.starts_with('@') {
        return None;
    }
    if !crate::transfer::sql_io::is_ascii_sql_number(t) {
        return None;
    }
    if count_significant_digits(t) > 15 {
        return None;
    }
    let v: f64 = t.parse().ok()?;
    if v.is_finite() {
        Some(v)
    } else {
        None
    }
}

pub fn truncate_xlsx_text(s: &str) -> (String, bool) {
    let char_count = s.chars().count();
    if char_count <= XLSX_MAX_CELL_CHARS {
        (s.to_string(), false)
    } else {
        let mut out: String = s.chars().take(XLSX_MAX_CELL_CHARS.saturating_sub(3)).collect();
        out.push_str("...");
        (out, true)
    }
}

fn display_width(s: &str) -> f64 {
    let mut w = 0.0f64;
    for ch in s.chars().take(120) {
        if ch == '\n' || ch == '\r' {
            break;
        }
        w += if ch.is_ascii() { 1.1 } else { 2.0 };
    }
    w + 3.0
}

pub struct StreamingXlsxWorkbook {
    workbook: Workbook,
    header_format: Format,
    used_names: HashSet<String>,
}

impl StreamingXlsxWorkbook {
    pub fn new() -> Self {
        let header_format = Format::new().set_bold();
        Self {
            workbook: Workbook::new(),
            header_format,
            used_names: HashSet::new(),
        }
    }

    pub fn begin_sheet(
        &mut self,
        raw_name: &str,
        headers: &[String],
    ) -> Result<StreamingXlsxSheet<'_>, String> {
        let sheet_name = sanitize_sheet_name(raw_name, &mut self.used_names);
        let sheet = self
            .workbook
            .add_worksheet_with_constant_memory()
            .map_err(|e| format!("创建 Excel 工作表失败：{}", e))?;
        sheet
            .set_name(&sheet_name)
            .map_err(|e| format!("设置工作表名失败（{}）：{}", sheet_name, e))?;
        let _ = sheet.set_freeze_panes(1, 0);

        let mut col_widths = Vec::with_capacity(headers.len());
        for (col_idx, h) in headers.iter().enumerate() {
            let (htext, _) = truncate_xlsx_text(h);
            col_widths.push(display_width(&htext).clamp(10.0, 48.0));
            sheet
                .write_string_with_format(0, col_idx as u16, &htext, &self.header_format)
                .map_err(|e| format!("写入 Excel 表头失败：{}", e))?;
        }
        for (col_idx, &w) in col_widths.iter().enumerate() {
            let _ = sheet.set_column_width(col_idx as u16, w);
        }

        Ok(StreamingXlsxSheet {
            sheet,
            next_row: 1,
            col_widths,
            stats: XlsxSheetStats::default(),
        })
    }

    pub fn save_to_path(mut self, path: &Path) -> Result<(), String> {
        self.workbook
            .save(path)
            .map_err(|e| format!("保存 Excel 文件失败（{}）：{}", path.display(), e))
    }
}

pub struct StreamingXlsxSheet<'a> {
    sheet: &'a mut Worksheet,
    next_row: u32,
    col_widths: Vec<f64>,
    pub stats: XlsxSheetStats,
}

impl<'a> StreamingXlsxSheet<'a> {
    pub fn write_mysql_row(
        &mut self,
        values: &[Value],
        is_binary_cols: &[bool],
    ) -> Result<bool, String> {
        if self.next_row >= XLSX_MAX_ROWS {
            self.stats.row_limit_hit = true;
            return Ok(false);
        }
        let r = self.next_row;
        for (c_idx, val) in values.iter().enumerate() {
            let col = c_idx as u16;
            let is_bin = is_binary_cols.get(c_idx).copied().unwrap_or(false);
            let width_sample = match val {
                Value::NULL => String::new(),
                Value::Int(i) => {
                    let s = i.to_string();
                    if count_significant_digits(&s) > 15 {
                        self.sheet
                            .write_string(r, col, &s)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                    } else {
                        self.sheet
                            .write_number(r, col, *i as f64)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                    }
                    s
                }
                Value::UInt(u) => {
                    let s = u.to_string();
                    if count_significant_digits(&s) > 15 {
                        self.sheet
                            .write_string(r, col, &s)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                    } else {
                        self.sheet
                            .write_number(r, col, *u as f64)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                    }
                    s
                }
                Value::Float(f) => {
                    if f.is_finite() {
                        self.sheet
                            .write_number(r, col, *f as f64)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                        f.to_string()
                    } else {
                        String::new()
                    }
                }
                Value::Double(d) => {
                    if d.is_finite() {
                        self.sheet
                            .write_number(r, col, *d)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                        d.to_string()
                    } else {
                        String::new()
                    }
                }
                Value::Date(y, m, d, h, min, s, us) => {
                    let txt = if *us > 0 {
                        format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:06}", y, m, d, h, min, s, us)
                    } else {
                        format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", y, m, d, h, min, s)
                    };
                    self.sheet
                        .write_string(r, col, &txt)
                        .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                    txt
                }
                Value::Time(neg, days, h, m, s, us) => {
                    let total_hours = (*days as u64) * 24 + (*h as u64);
                    let sign = if *neg { "-" } else { "" };
                    let txt = if *us > 0 {
                        format!("{}{:02}:{:02}:{:02}.{:06}", sign, total_hours, m, s, us)
                    } else {
                        format!("{}{:02}:{:02}:{:02}", sign, total_hours, m, s)
                    };
                    self.sheet
                        .write_string(r, col, &txt)
                        .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                    txt
                }
                Value::Bytes(bytes) => {
                    if is_bin {
                        let placeholder = format!("[BLOB {}]", format_blob_bytes(bytes.len()));
                        self.sheet
                            .write_string(r, col, &placeholder)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                        placeholder
                    } else {
                        match std::str::from_utf8(bytes) {
                            Ok(s) => {
                                if let Some(num) = parse_safe_xlsx_number(s) {
                                    self.sheet
                                        .write_number(r, col, num)
                                        .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                                    s.to_string()
                                } else {
                                    let (txt, trunc) = truncate_xlsx_text(s);
                                    if trunc {
                                        self.stats.cell_truncated = true;
                                    }
                                    self.sheet
                                        .write_string(r, col, &txt)
                                        .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                                    txt
                                }
                            }
                            Err(_) => {
                                let placeholder = format!("[BLOB {}]", format_blob_bytes(bytes.len()));
                                self.sheet
                                    .write_string(r, col, &placeholder)
                                    .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                                placeholder
                            }
                        }
                    }
                }
            };
            if (r as usize) <= WIDTH_SAMPLE_ROWS && c_idx < self.col_widths.len() && !width_sample.is_empty() {
                let w = display_width(&width_sample).clamp(10.0, 48.0);
                if w > self.col_widths[c_idx] {
                    self.col_widths[c_idx] = w;
                    let _ = self.sheet.set_column_width(col, w);
                }
            }
        }
        self.next_row += 1;
        self.stats.rows_written += 1;
        Ok(true)
    }

    pub fn write_cell_values_row(&mut self, cells: &[ExportCellInput]) -> Result<bool, String> {
        if self.next_row >= XLSX_MAX_ROWS {
            self.stats.row_limit_hit = true;
            return Ok(false);
        }
        let r = self.next_row;
        for (c_idx, cell) in cells.iter().enumerate() {
            let col = c_idx as u16;
            let width_sample = match cell.kind.as_str() {
                "null" => String::new(),
                "blob" => {
                    let txt = format!("[{}]", cell.value.trim_matches(['<', '>']));
                    self.sheet
                        .write_string(r, col, &txt)
                        .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                    txt
                }
                _ => {
                    if let Some(num) = parse_safe_xlsx_number(&cell.value) {
                        self.sheet
                            .write_number(r, col, num)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                        cell.value.clone()
                    } else {
                        let (txt, trunc) = truncate_xlsx_text(&cell.value);
                        if trunc {
                            self.stats.cell_truncated = true;
                        }
                        self.sheet
                            .write_string(r, col, &txt)
                            .map_err(|e| format!("写入 Excel 单元格失败：{}", e))?;
                        txt
                    }
                }
            };
            if (r as usize) <= WIDTH_SAMPLE_ROWS && c_idx < self.col_widths.len() && !width_sample.is_empty() {
                let w = display_width(&width_sample).clamp(10.0, 48.0);
                if w > self.col_widths[c_idx] {
                    self.col_widths[c_idx] = w;
                    let _ = self.sheet.set_column_width(col, w);
                }
            }
        }
        self.next_row += 1;
        self.stats.rows_written += 1;
        Ok(true)
    }
}
