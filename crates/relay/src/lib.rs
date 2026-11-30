//! share-doc Relay（最小版本）。
//!
//! - 每個 room（= 一個 workspace）在伺服器上有一份 `Workspace`，存在 `<data>/<room>.db`（SQLite，跟桌面版同一種格式）
//! - 客戶端用 WebSocket 連到 `/sync`，第一則訊息是 Hello（指定 room 和協定版本）
//! - 收到的 update 先寫進伺服器的正本，再轉播給同一個 room 的其他連線
//! - 圖片、GIF 等 blob 走 HTTP（跟 WebSocket 同一個埠）：
//!   `GET /blob/{room}` 列出 ID、`PUT /blob/{room}/{id}` 上傳、`GET /blob/{room}/{id}` 下載。
//!   ID 就是內容的 SHA-256，上傳時會驗證，不能用別人的 ID 塞假內容
//!
//! **還沒有帳號、權限和 E2EE**：知道 room ID 就能讀寫。預設只聽 127.0.0.1，只適合本機或信任的區網測試。

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use sd_core::blob::{blob_id, is_valid_blob_id};
use futures_util::{SinkExt, StreamExt};
use sd_core::sync::{negotiate, Message};
use sd_core::workspace::is_valid_doc_id;
use sd_core::Workspace;
use sd_storage::SqliteStore;
use tokio::net::TcpListener;
use tokio::sync::broadcast;

/// 單則訊息的上限（圖片不走這裡，blob 用 HTTP）。
const MAX_MESSAGE: usize = 32 * 1024 * 1024;
/// 單一 blob 的上限。
pub const MAX_BLOB: usize = 64 * 1024 * 1024;
/// 每個 room 轉播佇列的長度；跟不上的連線會被斷開，重新連線後用 Manifest 補齊。
const BROADCAST_CAPACITY: usize = 1024;
/// 等 Hello 的時間。
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);

/// 轉播給同一個 room 的訊息：(來源連線, 編碼後的訊息)。
type Broadcast = (u64, Arc<Vec<u8>>);

struct Room {
    ws: Mutex<Workspace>,
    tx: broadcast::Sender<Broadcast>,
}

pub struct Relay {
    data: PathBuf,
    rooms: Mutex<HashMap<String, Arc<Room>>>,
    next_conn: AtomicU64,
}

impl Relay {
    pub fn new(data: PathBuf) -> Arc<Self> {
        Arc::new(Self { data, rooms: Mutex::new(HashMap::new()), next_conn: AtomicU64::new(1) })
    }

    fn room(&self, id: &str) -> Result<Arc<Room>, String> {
        let mut rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(r) = rooms.get(id) {
            return Ok(r.clone());
        }
        std::fs::create_dir_all(&self.data).map_err(|e| format!("無法建立資料夾：{e}"))?;
        let store = SqliteStore::open(self.data.join(format!("{id}.db"))).map_err(|e| e.to_string())?;
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let room = Arc::new(Room { ws: Mutex::new(Workspace::open(Box::new(store))), tx });
        rooms.insert(id.to_owned(), room.clone());
        Ok(room)
    }

    /// 沒有人在用的時候，把 room 從記憶體卸下（資料已經在 SQLite 裡）。
    /// 「沒有人在用」= 只剩 map 和呼叫者自己拿著它：其他 WebSocket 連線、正在處理的 HTTP 請求都各自拿著一份，
    /// 包括剛拿到 room、還沒訂閱轉播的連線，所以不會卸下別人正在用的 room（避免同一個 room 出現兩份正本）。
    fn release(&self, id: &str, room: &Arc<Room>) {
        let mut rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        if Arc::strong_count(room) == 2 && rooms.get(id).is_some_and(|r| Arc::ptr_eq(r, room)) {
            rooms.remove(id);
        }
    }

    /// 目前載入記憶體的 room 數量（測試用）。
    pub fn loaded_rooms(&self) -> usize {
        self.rooms.lock().unwrap_or_else(|p| p.into_inner()).len()
    }
}

pub fn router(relay: Arc<Relay>) -> Router {
    Router::new()
        .route("/", get(|| async { concat!("share-doc relay ", env!("CARGO_PKG_VERSION"), "\n") }))
        .route("/healthz", get(|| async { "ok" }))
        .route("/sync", get(upgrade))
        .route("/blob/{room}", get(list_blobs))
        .route("/blob/{room}/{id}", get(get_blob).put(put_blob))
        .layer(DefaultBodyLimit::max(MAX_BLOB))
        .layer(axum::middleware::from_fn(cors))
        .with_state(relay)
}

/// Web 版從別的網址（App 本身）呼叫 blob API，需要 CORS。還沒有帳號，所以不用帶 cookie。
async fn cors(req: Request, next: Next) -> Response {
    let preflight = req.method() == Method::OPTIONS;
    let mut res = if preflight { StatusCode::NO_CONTENT.into_response() } else { next.run(req).await };
    let h = res.headers_mut();
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, PUT, OPTIONS"));
    h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Content-Type"));
    h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    res
}

fn bad(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, msg.into()).into_response()
}

/// 對某個 room 的正本做一件事（沒有 WebSocket 連線時，做完就從記憶體卸下）。
fn with_room<T>(relay: &Relay, room: &str, f: impl FnOnce(&mut Workspace) -> sd_core::Result<T>) -> Result<T, Response> {
    if !is_valid_doc_id(room) {
        return Err(bad(StatusCode::BAD_REQUEST, "room ID 只能有英數字、-、_、:"));
    }
    let r = relay.room(room).map_err(|e| bad(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let out = {
        let mut ws = r.ws.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut ws)
    };
    relay.release(room, &r);
    out.map_err(|e| bad(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

async fn list_blobs(State(relay): State<Arc<Relay>>, Path(room): Path<String>) -> Response {
    match with_room(&relay, &room, |ws| ws.list_blobs()) {
        Ok(ids) => ([(header::CONTENT_TYPE, "application/json")], format!("[{}]", ids.iter().map(|i| format!("\"{i}\"")).collect::<Vec<_>>().join(","))).into_response(),
        Err(r) => r,
    }
}

async fn get_blob(State(relay): State<Arc<Relay>>, Path((room, id)): Path<(String, String)>) -> Response {
    if !is_valid_blob_id(&id) {
        return bad(StatusCode::BAD_REQUEST, "blob ID 是 64 個十六進位字元");
    }
    match with_room(&relay, &room, |ws| ws.get_blob(&id)) {
        Ok(Some((mime, data))) => {
            let mime = HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream"));
            // 內容定址：同一個 ID 的內容永遠不變
            ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=31536000, immutable"))], data).into_response()
        }
        Ok(None) => bad(StatusCode::NOT_FOUND, "沒有這個 blob"),
        Err(r) => r,
    }
}

async fn put_blob(State(relay): State<Arc<Relay>>, Path((room, id)): Path<(String, String)>, headers: HeaderMap, body: Bytes) -> Response {
    if !is_valid_blob_id(&id) {
        return bad(StatusCode::BAD_REQUEST, "blob ID 是 64 個十六進位字元");
    }
    if blob_id(&body) != id {
        return bad(StatusCode::BAD_REQUEST, "內容跟 blob ID（SHA-256）不符");
    }
    let mime = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).filter(|m| m.len() <= 100 && !m.is_empty()).unwrap_or("application/octet-stream").to_owned();
    match with_room(&relay, &room, |ws| ws.put_blob(&body, &mime)) {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(r) => r,
    }
}

/// 在 listener 上提供服務，直到 shutdown 完成。
pub async fn serve(listener: TcpListener, relay: Arc<Relay>, shutdown: impl std::future::Future<Output = ()> + Send + 'static) -> std::io::Result<()> {
    axum::serve(listener, router(relay).into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(shutdown).await
}

async fn upgrade(ws: WebSocketUpgrade, State(relay): State<Arc<Relay>>) -> impl IntoResponse {
    ws.max_message_size(MAX_MESSAGE).on_upgrade(move |socket| async move {
        if let Err(e) = connection(socket, relay).await {
            eprintln!("[relay] 連線結束：{e}");
        }
    })
}

fn error(code: &str, message: impl Into<String>) -> WsMessage {
    WsMessage::Binary(Message::Error { code: code.into(), message: message.into() }.encode().into())
}

async fn connection(socket: WebSocket, relay: Arc<Relay>) -> Result<(), String> {
    let (mut sink, mut stream) = socket.split();

    // ── 第一則訊息必須是 Hello ──
    let first = match tokio::time::timeout(HELLO_TIMEOUT, stream.next()).await {
        Ok(Some(Ok(WsMessage::Binary(b)))) => b,
        Ok(_) => return Err("沒有收到 Hello".into()),
        Err(_) => return Err("等 Hello 逾時".into()),
    };
    let (room_id, version) = match Message::decode(&first) {
        Ok(Message::Hello { min, max, room, .. }) => {
            let Some(v) = negotiate(min, max) else {
                let _ = sink.send(error("version", format!("伺服器支援協定 {}–{}", sd_core::sync::MIN_PROTOCOL_VERSION, sd_core::sync::PROTOCOL_VERSION))).await;
                return Err("協定版本不相容".into());
            };
            if !is_valid_doc_id(&room) {
                let _ = sink.send(error("room", "room ID 只能有英數字、-、_、:")).await;
                return Err(format!("不合法的 room：{room}"));
            }
            (room, v)
        }
        _ => {
            let _ = sink.send(error("hello", "第一則訊息必須是 Hello")).await;
            return Err("第一則訊息不是 Hello".into());
        }
    };
    let room = relay.room(&room_id)?;
    let me = relay.next_conn.fetch_add(1, Ordering::Relaxed);
    let mut rx = room.tx.subscribe();
    sink.send(WsMessage::Binary(Message::Welcome { version, room: room_id.clone() }.encode().into())).await.map_err(|e| e.to_string())?;

    let result = loop {
        tokio::select! {
            incoming = stream.next() => {
                let data = match incoming {
                    Some(Ok(WsMessage::Binary(b))) => b,
                    Some(Ok(WsMessage::Close(_))) | None => break Ok(()),
                    Some(Ok(_)) => continue, // ping / pong / text：忽略
                    Some(Err(e)) => break Err(e.to_string()),
                };
                let msg = match Message::decode(&data) {
                    Ok(m) => m,
                    Err(e) => {
                        let _ = sink.send(error("bad-message", e.to_string())).await;
                        continue;
                    }
                };
                if let Message::Awareness { .. } = msg {
                    let _ = room.tx.send((me, Arc::new(data.to_vec())));
                    continue;
                }
                // 正本的修改在鎖裡同步完成（SQLite 寫入很短），不跨 await
                let outcome = {
                    let mut ws = room.ws.lock().unwrap_or_else(|p| p.into_inner());
                    ws.sync_handle(msg)
                };
                match outcome {
                    Ok(o) => {
                        for (doc, update) in o.applied {
                            let _ = room.tx.send((me, Arc::new(Message::Update { doc, update }.encode())));
                        }
                        let mut failed = None;
                        for r in o.replies {
                            if let Err(e) = sink.send(WsMessage::Binary(r.encode().into())).await {
                                failed = Some(e.to_string());
                                break;
                            }
                        }
                        if let Some(e) = failed {
                            break Err(e);
                        }
                    }
                    Err(e) => {
                        let _ = sink.send(error("rejected", e.to_string())).await;
                    }
                }
            }
            out = rx.recv() => match out {
                Ok((from, data)) if from != me => {
                    if let Err(e) = sink.send(WsMessage::Binary(data.to_vec().into())).await {
                        break Err(e.to_string());
                    }
                }
                Ok(_) => {}
                // 跟不上：斷線讓客戶端重新連線，用 Manifest 補齊漏掉的
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    let _ = sink.send(error("lagged", format!("漏掉 {n} 則訊息，請重新連線"))).await;
                    break Err("轉播佇列滿了".into());
                }
                Err(broadcast::error::RecvError::Closed) => break Ok(()),
            }
        }
    };
    drop(rx);
    relay.release(&room_id, &room);
    result
}
