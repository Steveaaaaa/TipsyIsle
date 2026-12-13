use std::{sync::{Arc, Mutex}, thread, net::UdpSocket};
use serde_json::{json, Value};
use tauri::State;
use tiny_http::{Header, Method, Response, Server};
use crate::storage::KvState;
use rusqlite::{Connection, OptionalExtension};

const PACKET_CHUNK_BYTES: usize = 256 * 1024;
const MAX_INCOMING_QUEUE: usize = 8;

#[derive(Default)]
pub struct LanHost {
    listener: Mutex<Option<Arc<Server>>>,
    discovery: Mutex<Option<crate::lan_discovery::Discovery>>,
    publication: Mutex<Option<(String, String)>>,
    reading: Mutex<Option<(String, Value)>>,
}
fn read(db: &Connection) -> Result<Value, String> {
    let value: Option<String> = db.query_row("SELECT value FROM kv_store WHERE key='lan_transport'", [], |row| row.get(0)).optional().map_err(|e| e.to_string())?;
    serde_json::from_str(value.as_deref().unwrap_or("{}")).map_err(|e| e.to_string())
}
fn save(db: &Connection, value: &Value) -> Result<(), String> {
    db.execute("INSERT INTO kv_store(key,value) VALUES ('lan_transport',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [value.to_string()]).map_err(|e| e.to_string())?; Ok(())
}
fn addresses() -> Vec<String> {
    // Selecting a route does not transmit a packet or require Internet connectivity.
    UdpSocket::bind("0.0.0.0:0").ok().and_then(|socket| {
        socket.connect("192.168.1.1:80").ok()?;
        Some(format!("http://{}:5192", socket.local_addr().ok()?.ip()))
    }).into_iter().collect()
}
#[tauri::command]
pub async fn tipsy_lan_control(action: String, payload: Value, kv: State<'_, KvState>, host: State<'_, LanHost>) -> Result<Value, String> {
    let mut listener = host.listener.lock().map_err(|e| e.to_string())?;
    let db = kv.0.lock().map_err(|e| e.to_string())?;
    if action == "read-incoming" {
        let id = payload["id"].as_str().ok_or("缺少同步包编号")?;
        let mut reading = host.reading.lock().map_err(|e| e.to_string())?;
        if reading.as_ref().is_none_or(|(current, _)| current != id) {
            let mut data = read(&db)?;
            let packet = if let Some(item) = data["queue"].as_array_mut().and_then(|items| items.iter_mut().find(|item| item["id"] == id)) {
                item["packet"].take()
            } else if data["incoming"]["id"] == id {
                data["incoming"]["packet"].take()
            } else { return Err("同步包已不存在".into()); };
            *reading = Some((id.to_owned(), packet));
        }
        let page = incoming_page(&reading.as_ref().unwrap().1, &payload)?;
        if page["next"] == page["total"] { reading.take(); }
        return Ok(page);
    }
    let publication = if action == "publish-part" {
        let mut pending = host.publication.lock().map_err(|e| e.to_string())?;
        let packet = receive_publication(&mut pending, &payload)?;
        if packet.is_none() { return Ok(Value::Null); }
        packet
    } else { None };
    let mut data = read(&db)?;
    match action.as_str() {
        "start" => {
            if !data["secret"].is_null() && data["secret"] != payload["secret"] {
                host.reading.lock().map_err(|e| e.to_string())?.take();
                host.publication.lock().map_err(|e| e.to_string())?.take();
                data["queue"] = json!([]); data.as_object_mut().unwrap().remove("incoming"); data.as_object_mut().unwrap().remove("outgoing");
                data.as_object_mut().unwrap().remove("lastIncomingIv");
            }
            if listener.is_none() {
                let server = Arc::new(Server::http("0.0.0.0:5192").map_err(|e| format!("无法开启局域网连接：{e}"))?);
                let worker = server.clone(); let database = kv.0.clone();
                thread::Builder::new().name("lan-sync".into()).spawn(move || {
                    for mut request in worker.incoming_requests() {
                        let result = (|| -> Result<(u16, Value), String> {
                            // Native HTTP carries the app origin even though it runs outside the WebView.
                            if request.headers().iter().any(|h| h.field.equiv("Origin") && !matches!(h.value.as_str(),
                                "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost" | "http://localhost:5179" | "http://127.0.0.1:5179")) {
                                return Ok((403, json!({"error":"请求来源不受支持，请通过微醺屿应用进行同步"})));
                            }
                            let mut body = String::new();
                            if request.method() == &Method::Post { request.as_reader().read_to_string(&mut body).map_err(|e| e.to_string())?; }
                            let db = database.lock().map_err(|e| e.to_string())?;
                            let mut state = read(&db)?;
                            let authorization = format!("Bearer {}", state["token"].as_str().unwrap_or(""));
                            if state["enabled"] != true || !request.headers().iter().any(|h| h.field.equiv("Authorization") && h.value.as_str() == authorization) {
                                return Ok((401, json!({"error":"配对码不正确或连接已关闭"})));
                            }
                            match (request.method(), request.url()) {
                                (&Method::Get, "/hello") => Ok((200, json!({"deviceId":state["deviceId"],"name":state["name"],"protocol":2,"packetId":state["outgoing"]["iv"]}))),
                                (&Method::Post, "/exchange") => {
                                    let packet: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
                                    if enqueue_incoming(&mut state, packet) {
                                        save(&db, &state)?;
                                    }
                                    Ok((200, json!({"packet":state["outgoing"]})))
                                },
                                _ => Ok((404, json!({"error":"Not Found"}))),
                            }
                        })();
                        let (code, value) = result.unwrap_or_else(|error| (500, json!({"error":error})));
                        let _ = request.respond(Response::from_string(value.to_string()).with_status_code(code)
                            .with_header(Header::from_bytes("Content-Type", "application/json").unwrap()));
                    }
                }).map_err(|e| e.to_string())?;
                *listener = Some(server);
            }
            data["deviceId"] = payload["deviceId"].clone(); data["name"] = payload["name"].clone();
            data["secret"] = payload["secret"].clone(); data["token"] = payload["token"].clone(); data["enabled"] = json!(true); save(&db, &data)?;
            let identity = json!({"deviceId":data["deviceId"],"name":data["name"]});
            let mut discovery = host.discovery.lock().map_err(|e| e.to_string())?;
            if let Some(current) = discovery.as_ref() { current.update(identity); }
            else { *discovery = Some(crate::lan_discovery::Discovery::start(identity)?); }
        },
        "stop" => {
            data["enabled"] = json!(false); save(&db, &data)?;
            host.reading.lock().map_err(|e| e.to_string())?.take();
            host.publication.lock().map_err(|e| e.to_string())?.take();
            host.discovery.lock().map_err(|e| e.to_string())?.take();
            if let Some(server) = listener.take() { server.unblock(); }
        },
        "publish" => { if data["outgoing"]["iv"] != payload["packet"]["iv"] { data["outgoing"] = payload["packet"].clone(); save(&db, &data)?; } },
        "publish-part" => {
            if let Some(packet) = publication {
                data["outgoing"] = packet;
                save(&db, &data)?;
            }
            return Ok(Value::Null);
        },
        "ack" => {
            let mut reading = host.reading.lock().map_err(|e| e.to_string())?;
            if reading.as_ref().is_some_and(|(id, _)| payload["id"] == *id) { reading.take(); }
            if let Some(items) = data["queue"].as_array_mut() { items.retain(|item| item["id"] != payload["id"]); }
            if data["incoming"]["id"] == payload["id"] { data.as_object_mut().unwrap().remove("incoming"); }
            save(&db, &data)?;
        },
        "revoke" => {
            host.reading.lock().map_err(|e| e.to_string())?.take();
            host.publication.lock().map_err(|e| e.to_string())?.take();
            data["queue"] = json!([]); data.as_object_mut().unwrap().remove("incoming"); data.as_object_mut().unwrap().remove("outgoing"); data.as_object_mut().unwrap().remove("lastIncomingIv"); data["secret"] = payload["secret"].clone(); data["token"] = payload["token"].clone(); save(&db, &data)?;
        },
        _ => {},
    }
    data["enabled"] = json!(listener.is_some() && data["enabled"] == true);
    data["addresses"] = json!(addresses());
    data["nearby"] = json!(host.discovery.lock().map_err(|e| e.to_string())?.as_ref().map(|d| d.list()).unwrap_or_default());
    Ok(public_status(data))
}

fn enqueue_incoming(state: &mut Value, packet: Value) -> bool {
    let Some(iv) = packet["iv"].as_str().filter(|text| !text.is_empty()).map(str::to_owned) else { return false; };
    if state["lastIncomingIv"].as_str() == Some(iv.as_str()) { return false; }
    let incoming_id = json!(iv);
    if !state["queue"].is_array() { state["queue"] = json!([]); }
    let queue = state["queue"].as_array_mut().unwrap();
    queue.retain(|item| item["id"] != incoming_id);
    queue.push(json!({"id": incoming_id.clone(), "packet": packet}));
    if queue.len() > MAX_INCOMING_QUEUE {
        let excess = queue.len() - MAX_INCOMING_QUEUE;
        queue.drain(0..excess);
        if let Some(obj) = state.as_object_mut() { obj.remove("incoming"); }
    }
    state["lastIncomingIv"] = incoming_id;
    true
}

fn incoming_items(state: &Value) -> impl Iterator<Item = &Value> {
    state["queue"].as_array().into_iter().flatten()
        .chain(state.get("incoming").filter(|item| item.is_object()))
}

fn public_status(mut state: Value) -> Value {
    let ids: Vec<_> = incoming_items(&state).filter_map(|item| item["id"].as_str()).collect();
    let ids = json!(ids);
    let fields = state.as_object_mut().unwrap();
    for field in ["queue", "incoming", "outgoing", "token"] { fields.remove(field); }
    fields.insert("incomingIds".into(), ids);
    state
}

fn incoming_page(packet: &Value, payload: &Value) -> Result<Value, String> {
    let iv = packet["iv"].as_str().ok_or("同步包格式无效")?;
    let text = packet["ciphertext"].as_str().ok_or("同步包格式无效")?;
    let offset = payload["offset"].as_u64().and_then(|value| usize::try_from(value).ok()).ok_or("无效同步包读取位置")?;
    let next = text.len().min(offset.saturating_add(PACKET_CHUNK_BYTES));
    let chunk = text.get(offset..next).ok_or("无效同步包读取位置")?;
    Ok(json!({"iv":iv,"chunk":chunk,"next":next,"total":text.len()}))
}

fn receive_publication(pending: &mut Option<(String, String)>, payload: &Value) -> Result<Option<Value>, String> {
    let iv = payload["iv"].as_str().filter(|text| !text.is_empty() && text.len() <= 64).ok_or("无效同步包编号")?;
    let chunk = payload["chunk"].as_str().filter(|text| text.is_ascii() && text.len() <= PACKET_CHUNK_BYTES).ok_or("无效同步分块")?;
    let offset = payload["offset"].as_u64().ok_or("无效同步包写入位置")?;
    if offset == 0 { *pending = Some((iv.to_owned(), String::new())); }
    let (current, text) = pending.as_mut().ok_or("同步包写入尚未开始")?;
    if current != iv || offset != text.len() as u64 { return Err("同步包写入顺序无效".into()); }
    text.push_str(chunk);
    if payload["done"] == true {
        let (iv, ciphertext) = pending.take().unwrap();
        return Ok(Some(json!({"iv":iv,"ciphertext":ciphertext})));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mailbox_status_and_packet_pages_keep_large_legacy_messages_available() {
        let text = "A".repeat(PACKET_CHUNK_BYTES * 3 + 1);
        let packet = json!({"iv":"old-iv","ciphertext":text});
        let state = json!({"queue":[{"id":"queued","packet":packet}],"incoming":{"id":"legacy","packet":packet},"outgoing":packet});
        let status = public_status(state);
        assert_eq!(status, json!({"incomingIds":["queued","legacy"]}));
        let mut offset = 0;
        let mut restored = String::new();
        while offset < text.len() {
            let page = incoming_page(&packet, &json!({"offset":offset})).unwrap();
            let chunk = page["chunk"].as_str().unwrap();
            assert!(chunk.len() <= PACKET_CHUNK_BYTES);
            restored.push_str(chunk);
            offset = page["next"].as_u64().unwrap() as usize;
        }
        assert_eq!(restored, text);
    }

    #[test]
    fn publishing_requires_order_and_exposes_only_the_finished_packet() {
        let mut pending = None;
        assert!(receive_publication(&mut pending, &json!({"iv":"new","chunk":"abc","offset":0})).unwrap().is_none());
        assert!(receive_publication(&mut pending, &json!({"iv":"new","chunk":"def","offset":4})).is_err());
        let packet = receive_publication(&mut pending, &json!({"iv":"new","chunk":"def","offset":3,"done":true})).unwrap();
        assert_eq!(packet, Some(json!({"iv":"new","ciphertext":"abcdef"})));
        assert!(pending.is_none());
    }

    #[test]
    fn incoming_queue_caps_size_and_deduplicates_packets() {
        let mut state = json!({"incoming":{"id":"legacy","packet":{"iv":"legacy","ciphertext":"x"}}});
        for index in 0..12 {
            assert!(enqueue_incoming(&mut state, json!({"iv": format!("iv-{index}"), "ciphertext": "abc"})));
        }
        assert!(!enqueue_incoming(&mut state, json!({"iv": "iv-11", "ciphertext": "abc"})));
        let ids: Vec<&str> = state["queue"].as_array().unwrap().iter().filter_map(|item| item["id"].as_str()).collect();
        assert_eq!(ids, vec!["iv-4", "iv-5", "iv-6", "iv-7", "iv-8", "iv-9", "iv-10", "iv-11"]);
        assert!(state.get("incoming").is_none());
    }
}
