use crate::db_manager::{
    fetch_database_tables_on_conn, fetch_table_structure_on_conn, ColumnMeta,
    DbManagerState, TableObjectMeta,
};
use crate::error_doctor::translate_connection_error;
use mysql_async::Conn;
use serde::Serialize;
use tauri::State;

/* ==================== 6. ER 关系图后端拓扑读取 ==================== */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErTableNode {
    pub name: String,
    pub table_type: String,
    pub comment: String,
    pub columns: Vec<ColumnMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErRelationEdge {
    pub constraint_name: String,
    pub from_table: String,
    pub from_column: String,
    pub to_schema: String,
    pub to_table: String,
    pub to_column: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ErGraphData {
    pub database: String,
    pub tables: Vec<ErTableNode>,
    pub relations: Vec<ErRelationEdge>,
}

#[tauri::command]
pub async fn fetch_database_er_graph(
    state: State<'_, DbManagerState>,
    database: String,
) -> Result<ErGraphData, String> {
    let meta = state
        .runtime_meta
        .read()
        .await
        .clone()
        .ok_or_else(|| "当前未连接 MySQL 数据库".to_string())?;
    let mut conn = Conn::new(meta.opts).await.map_err(|e| {
        translate_connection_error(
            &e,
            &meta.info.host,
            meta.info.port,
            &meta.info.user,
            Some(&database),
        )
    })?;

    let tbl_metas: Vec<TableObjectMeta> = fetch_database_tables_on_conn(&mut conn, &database).await?;
    let mut tables = Vec::with_capacity(tbl_metas.len());
    let mut relations = Vec::new();

    for t in tbl_metas {
        if let Ok(st) = fetch_table_structure_on_conn(&mut conn, &database, &t.name).await {
            for fk in st.foreign_keys {
                relations.push(ErRelationEdge {
                    constraint_name: fk.constraint_name,
                    from_table: t.name.clone(),
                    from_column: fk.column_name,
                    to_schema: fk.referenced_table_schema,
                    to_table: fk.referenced_table_name,
                    to_column: fk.referenced_column_name,
                });
            }
            tables.push(ErTableNode {
                name: t.name,
                table_type: t.table_type,
                comment: t.comment,
                columns: st.columns,
            });
        }
    }
    let _ = conn.disconnect().await;

    Ok(ErGraphData {
        database,
        tables,
        relations,
    })
}

