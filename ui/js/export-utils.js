function escapeSqlStringLiteral(s) {
  return `'${String(s)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\0/g, "\\0")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")}'`;
}

export function escapeMysqlIdent(name) {
  return `\`${String(name).replace(/`/g, "``")}\``;
}

export function formatCellForExport(cell) {
  if (!cell || cell.kind === "null") return null;
  return cell.value ?? "";
}

export function formatRowsAs(format, columns, rows, target = {}) {
  const cols = columns || [];
  const colNames = cols.map((c) => c.name || "");
  const dbIdent = target.database ? `${escapeMysqlIdent(target.database)}.` : "";
  const tblIdent = escapeMysqlIdent(target.table || "table_name");
  const fullTbl = `${dbIdent}${tblIdent}`;

  if (format === "markdown") {
    const header = `| ${colNames.join(" | ")} |`;
    const sep = `| ${colNames.map(() => "---").join(" | ")} |`;
    const body = rows.map(
      (r) =>
        `| ${r
          .map((c) => {
            const v = formatCellForExport(c);
            return (v === null ? "NULL" : String(v)).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
          })
          .join(" | ")} |`
    );
    return [header, sep, ...body].join("\n");
  }

  if (format === "json") {
    const objs = rows.map((r) => {
      const o = {};
      colNames.forEach((name, idx) => {
        o[name] = formatCellForExport(r[idx]);
      });
      return o;
    });
    return JSON.stringify(objs, null, 2);
  }

  if (format === "insert" || format === "sql") {
    const colIdents = colNames.map(escapeMysqlIdent).join(", ");
    return rows
      .map((r) => {
        const vals = r.map((c) => {
          if (!c || c.kind === "null") return "NULL";
          return escapeSqlStringLiteral(c.value ?? "");
        });
        return `INSERT INTO ${fullTbl} (${colIdents}) VALUES (${vals.join(", ")});`;
      })
      .join("\n");
  }

  // csv (UTF-8 friendly; BOM added on disk save if requested)
  const csvEsc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const lines = [colNames.map(csvEsc).join(",")];
  for (const r of rows) {
    lines.push(
      r
        .map((c) => {
          const v = formatCellForExport(c);
          return v === null ? "" : csvEsc(v);
        })
        .join(",")
    );
  }
  return lines.join("\n");
}
