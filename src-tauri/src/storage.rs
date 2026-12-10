use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::{collections::HashMap, path::Path, sync::{Arc, Mutex, OnceLock}};
use tauri::State;

/// Every invoke crosses the Android WebView as a single Java string, so one message
/// larger than this can exhaust the app heap before it is ever parsed.
const MAX_MESSAGE_CHARS: i64 = 1 << 19;

pub struct KvState(pub Arc<Mutex<Connection>>);
impl KvState {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        let connection = Connection::open(path)?;
        connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL);")?;
        Ok(Self(Arc::new(Mutex::new(connection))))
    }
}

fn write_rows(connection: &Arc<Mutex<Connection>>, rows: HashMap<String, String>) -> Result<(), String> {
    let mut connection = connection.lock().map_err(|e| e.to_string())?;
    let transaction = connection.transaction().map_err(|e| e.to_string())?;
    {
        let mut statement = transaction.prepare_cached(
            "INSERT INTO kv_store(key,value) VALUES (?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        ).map_err(|e| e.to_string())?;
        for (key, value) in rows {
            statement.execute(params![key, value]).map_err(|e| e.to_string())?;
        }
    }
    transaction.commit().map_err(|e| e.to_string())
}

fn staged_writes() -> &'static Mutex<HashMap<String, HashMap<String, String>>> {
    static STAGED: OnceLock<Mutex<HashMap<String, HashMap<String, String>>>> = OnceLock::new();
    STAGED.get_or_init(|| Mutex::new(HashMap::new()))
}

#[tauri::command]
pub async fn tipsy_kv_get(key: Option<String>, keys: Option<Vec<String>>, state: State<'_, KvState>) -> Result<tauri::ipc::Response, String> {
    let connection = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let connection = connection.lock().map_err(|e| e.to_string())?;
        if let Some(keys) = keys {
            let mut length_statement = connection.prepare_cached("SELECT length(value) FROM kv_store WHERE key=?1").map_err(|e| e.to_string())?;
            let mut value_statement = connection.prepare_cached("SELECT value FROM kv_store WHERE key=?1").map_err(|e| e.to_string())?;
            let mut out = String::with_capacity(keys.len().saturating_mul(64).max(2));
            out.push_str("{\"values\":{");
            let mut oversized = String::new();
            for (index, key) in keys.iter().enumerate() {
                if index > 0 { out.push(','); }
                out.push_str(&serde_json::to_string(key).map_err(|e| e.to_string())?);
                out.push(':');
                let length: Option<i64> = length_statement.query_row([key], |row| row.get(0)).optional().map_err(|e| e.to_string())?;
                match length {
                    Some(length) if length > MAX_MESSAGE_CHARS => {
                        if !oversized.is_empty() { oversized.push(','); }
                        oversized.push_str(&serde_json::to_string(key).map_err(|e| e.to_string())?);
                        out.push_str("null");
                    }
                    Some(_) => {
                        let value: String = value_statement.query_row([key], |row| row.get(0)).map_err(|e| e.to_string())?;
                        out.push_str(&value);
                    }
                    None => out.push_str("null"),
                }
            }
            out.push_str("},\"oversized\":[");
            out.push_str(&oversized);
            out.push_str("]}");
            return Ok(tauri::ipc::Response::new(out));
        }
        let key = key.ok_or("缺少读取键")?;
        let value: Option<String> = connection.query_row(
            "SELECT value FROM kv_store WHERE key=?1", [key], |row| row.get(0),
        ).optional().map_err(|e| e.to_string())?;
        Ok(tauri::ipc::Response::new(value.unwrap_or_else(|| "null".to_string())))
    }).await.map_err(|e| e.to_string())?
}

/// One bounded slice of a stored value. Callers loop until `next` reaches `total`.
#[tauri::command]
pub async fn tipsy_kv_get_chunk(key: String, offset: Option<i64>, state: State<'_, KvState>) -> Result<tauri::ipc::Response, String> {
    let connection = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let connection = connection.lock().map_err(|e| e.to_string())?;
        let offset = offset.unwrap_or(0).max(0);
        let row: Option<(String, i64)> = connection.query_row(
            "SELECT substr(value, ?2, ?3), length(value) FROM kv_store WHERE key=?1",
            params![key, offset + 1, MAX_MESSAGE_CHARS],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional().map_err(|e| e.to_string())?;
        let (chunk, total) = row.unwrap_or_default();
        let next = (offset + chunk.chars().count() as i64).min(total);
        Ok(tauri::ipc::Response::new(serde_json::json!({ "total": total, "next": next, "chunk": chunk }).to_string()))
    }).await.map_err(|e| e.to_string())?
}

/// A `transaction` id stages rows across several bounded messages and commits them
/// together, so a large snapshot stays atomic without producing one huge message.
#[tauri::command]
pub async fn tipsy_kv_set_many(
    values: HashMap<String, Value>,
    transaction: Option<String>,
    commit: Option<bool>,
    discard: Option<bool>,
    state: State<'_, KvState>,
) -> Result<(), String> {
    let connection = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let rows = values.into_iter()
            .map(|(key, value)| serde_json::to_string(&value).map(|value| (key, value)))
            .collect::<Result<HashMap<_, _>, _>>().map_err(|e| e.to_string())?;
        let Some(id) = transaction else { return write_rows(&connection, rows); };
        let mut staged = staged_writes().lock().map_err(|e| e.to_string())?;
        if discard == Some(true) { staged.remove(&id); return Ok(()); }
        staged.entry(id.clone()).or_default().extend(rows);
        if commit != Some(true) { return Ok(()); }
        let rows = staged.remove(&id).unwrap_or_default();
        drop(staged);
        write_rows(&connection, rows)
    }).await.map_err(|e| e.to_string())?
}
