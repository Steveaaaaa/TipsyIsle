use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::{collections::HashMap, path::Path, sync::{Arc, Mutex, OnceLock}, time::Instant};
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

// Keep both the uncompressed scratch buffer and the actual WebView reply bounded.
const MAX_READ_BYTES: usize = 2 << 20;
const MAX_REPLY_BYTES: usize = MAX_MESSAGE_CHARS as usize;

fn read_page(connection: &Connection, keys: &[String], compress: bool) -> Result<String, String> {
    let mut query = connection.prepare_cached(
        "SELECT CASE WHEN octet_length(value) <= ?2 THEN value END FROM kv_store WHERE key=?1",
    ).map_err(|e| e.to_string())?;
    let mut fields = String::new();
    let mut plain_end = (0, 0);
    let mut consumed = 0;
    let mut oversized = Vec::new();
    // Leave room for the wrapper, count, and array of oversized keys.
    let budget = if compress { MAX_READ_BYTES } else { MAX_REPLY_BYTES - 128 };
    for key in keys {
        let encoded = serde_json::to_string(key).map_err(|e| e.to_string())?;
        let value: Option<Option<String>> = query.query_row(params![key, budget as i64], |r| r.get(0))
            .optional().map_err(|e| e.to_string())?;
        let large = value == Some(None);
        let text = value.flatten();
        let text = text.as_deref().unwrap_or("null");
        let field_len = encoded.len() + 2 + text.len();
        if consumed > 0 && (large || fields.len() + field_len > budget) { break; }
        if consumed > 0 { fields.push(','); }
        fields.push_str(&encoded);
        fields.push(':');
        fields.push_str(text);
        consumed += 1;
        if large { oversized.push(key); break; }
        if fields.len() <= MAX_REPLY_BYTES - 128 { plain_end = (consumed, fields.len()); }
    }
    let packet = |fields: &str, count: usize, oversized: &[&String]| -> Result<String, String> {
        let keys = serde_json::to_string(oversized).map_err(|e| e.to_string())?;
        Ok(format!("{{\"values\":{{{fields}}},\"oversized\":{keys},\"consumed\":{count}}}"))
    };
    let out = packet(&fields, consumed, &oversized)?;
    #[cfg(target_os = "android")]
    if compress && out.len() >= 32768 {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use flate2::{write::GzEncoder, Compression};
        use std::io::Write;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(out.as_bytes()).map_err(|e| e.to_string())?;
        let bytes = encoder.finish().map_err(|e| e.to_string())?;
        if bytes.len().div_ceil(3) * 4 + 11 <= MAX_REPLY_BYTES && bytes.len() * 2 < out.len() {
            return Ok(format!("{{\"gzip\":\"{}\"}}", STANDARD.encode(bytes)));
        }
    }
    if out.len() <= MAX_REPLY_BYTES { return Ok(out); }
    // A poorly compressible page still crosses the bridge within its size limit.
    if plain_end.0 > 0 { return packet(&fields[..plain_end.1], plain_end.0, &[]); }
    let fallback = packet("", 1, &[&keys[0]])?;
    if fallback.len() > MAX_REPLY_BYTES { return Err("存档键超过传输上限".into()); }
    Ok(fallback)
}

#[tauri::command]
pub async fn tipsy_kv_get(key: Option<String>, keys: Option<Vec<String>>, compress: Option<bool>, paged: Option<bool>, state: State<'_, KvState>) -> Result<tauri::ipc::Response, String> {
    let connection = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let connection = connection.lock().map_err(|e| e.to_string())?;
        if let Some(keys) = keys {
            if paged == Some(true) {
                return read_page(&connection, &keys, compress == Some(true)).map(tauri::ipc::Response::new);
            }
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
            drop(length_statement);
            drop(value_statement);
            drop(connection);
            #[cfg(target_os = "android")]
            if compress == Some(true) && out.len() >= 32768 {
                use base64::{engine::general_purpose::STANDARD, Engine};
                use flate2::{write::GzEncoder, Compression};
                use std::io::Write;
                let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
                encoder.write_all(out.as_bytes()).map_err(|e| e.to_string())?;
                let bytes = encoder.finish().map_err(|e| e.to_string())?;
                if bytes.len() * 2 < out.len() {
                    return Ok(tauri::ipc::Response::new(format!("{{\"gzip\":\"{}\"}}", STANDARD.encode(bytes))));
                }
            }
            #[cfg(not(target_os = "android"))]
            let _ = compress;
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

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KvWriteTiming {
    native_ms: f64,
    sqlite_ms: f64,
    value_bytes: usize,
}

/// A `transaction` id stages rows across several bounded messages and commits them
/// together, so a large snapshot stays atomic without producing one huge message.
#[tauri::command]
pub async fn tipsy_kv_set_many(
    values: HashMap<String, Value>,
    transaction: Option<String>,
    commit: Option<bool>,
    discard: Option<bool>,
    measure: Option<bool>,
    state: State<'_, KvState>,
) -> Result<Option<KvWriteTiming>, String> {
    let connection = state.0.clone();
    let started = measure.unwrap_or(false).then(Instant::now);
    let mut timing = started.map(|_| KvWriteTiming::default());
    let mut timing = tauri::async_runtime::spawn_blocking(move || {
        let rows = values.into_iter()
            .map(|(key, value)| serde_json::to_string(&value).map(|value| (key, value)))
            .collect::<Result<HashMap<_, _>, _>>().map_err(|e| e.to_string())?;
        if let Some(timing) = &mut timing { timing.value_bytes = rows.values().map(String::len).sum(); }
        let rows = if let Some(id) = transaction {
            let mut staged = staged_writes().lock().map_err(|e| e.to_string())?;
            if discard == Some(true) { staged.remove(&id); return Ok(timing); }
            staged.entry(id.clone()).or_default().extend(rows);
            if commit != Some(true) { return Ok(timing); }
            staged.remove(&id).unwrap_or_default()
        } else { rows };
        let sqlite_at = timing.as_ref().map(|_| Instant::now());
        write_rows(&connection, rows)?;
        if let (Some(timing), Some(sqlite_at)) = (&mut timing, sqlite_at) {
            timing.sqlite_ms = sqlite_at.elapsed().as_secs_f64() * 1000.0;
        }
        Ok::<_, String>(timing)
    }).await.map_err(|e| e.to_string())??;
    if let (Some(timing), Some(started)) = (&mut timing, started) {
        timing.native_ms = started.elapsed().as_secs_f64() * 1000.0;
    }
    Ok(timing)
}
