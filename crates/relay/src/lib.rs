//! share-doc Relay。
//!
//! - 帳號、成員、邀請存在 `<data>/accounts.sqlite`（見 [`auth`]），HTTP API 見 [`api`]
//! - 每個 room（= 一個 workspace）在伺服器上有一份 `Workspace`，存在 `<data>/<room>.db`（SQLite，跟桌面版同一種格式）
//! - 客戶端用 WebSocket 連到 `/sync`：Hello（room 和協定版本）→ Auth（登入 token）→ Welcome + Access（角色）；
//!   viewer 送來的修改會被拒絕。權限改變（改角色、移除成員、登出）時，連線中的人會收到新的 Access 或被斷線
//! - 收到的 update 先寫進伺服器的正本，再轉播給同一個 room 的其他連線
//! - 圖片、GIF 等 blob 走 HTTP（跟 WebSocket 同一個埠，要帶 `Authorization: Bearer <token>`；讀要是成員，寫要 editor 以上）：
//!   `GET /blob/{room}` 列出 ID、`PUT /blob/{room}/{id}` 上傳（一次傳完，最多 [`MAX_PUT`]）、`GET /blob/{room}/{id}` 下載。
//!   ID 就是內容的 SHA-256，上傳時會驗證，不能用別人的 ID 塞假內容
//! - 大檔案分段上傳（可以續傳，最多 [`MAX_BLOB`]）：
//!   `GET /blob/{room}/{id}/upload` 問已經收到多少；
//!   `PUT /blob/{room}/{id}/upload?offset=<已收到>&size=<總大小>` 傳下一段（每段最多 [`MAX_CHUNK`]）。
//!   兩個都回 `{"offset":<已收到>,"done":<是否完成>}`；offset 對不上（或別人正在傳同一個）回 409，照回傳的 offset 接著傳。
//!   收完時驗證 SHA-256，才存進 room。傳到一半的暫存在 `<data>/uploads/`，一天沒動就刪掉
//! - 沒人用的 blob 定期清掉（[`Relay::gc_all`]，規則見 `sd_core::gc`：連續 30 天沒有任何筆記、資料列引用才刪）
//!
//! - E2EE 的 room（`rooms.generation > 0`，見 [`keys`]）存在 `<data>/<room>.e2ee.db`：只有密文紀錄和加密過的 blob，
//!   連線走協定 v3 的 Pull / Push（[`sd_core::e2ee::SealedRoom`]），伺服器看不到內容、也不清 blob（由客戶端用 DELETE 刪）。
//!   從明文轉換見 [`convert`]。

pub mod access;
pub mod api;
pub mod auth;
pub mod backup;
pub mod convert;
pub mod keys;
pub mod magic;

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, RawQuery, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::Router;
use sd_core::blob::{blob_id, is_valid_blob_id};
use futures_util::{SinkExt, StreamExt};
use sd_core::sync::{negotiate, Message};
use sd_core::workspace::is_valid_doc_id;
use sd_core::e2ee::SealedRoom;
use sd_core::Workspace;
use sd_storage::{SqliteSealedStore, SqliteStore};
use access::Access;
use auth::{Accounts, Change, Registration, Role, User};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc};

/// 單則訊息的上限（圖片不走這裡，blob 用 HTTP）。
const MAX_MESSAGE: usize = 32 * 1024 * 1024;
/// 單一 blob 的上限（分段上傳）。
pub const MAX_BLOB: usize = 256 * 1024 * 1024;
/// 一次傳完（`PUT /blob/{room}/{id}`）的上限。比這個大的要分段上傳。
pub const MAX_PUT: usize = 64 * 1024 * 1024;
/// 分段上傳每一段的上限。
pub const MAX_CHUNK: usize = 8 * 1024 * 1024;
/// 多久清一次沒人用的 blob。
pub const GC_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// 傳到一半的分段上傳，多久沒動就刪掉。
const STALE_UPLOAD: Duration = Duration::from_secs(24 * 60 * 60);
/// 每個 room 轉播佇列的長度；跟不上的連線會被斷開，重新連線後用 Manifest 補齊。
const BROADCAST_CAPACITY: usize = 1024;
/// 等 Hello、Auth 的時間。
const HELLO_TIMEOUT: Duration = Duration::from_secs(10);

/// 轉播給同一個 room 的訊息：(來源連線, 哪份文件（游標的文件 ID 解析不出來時是 None）, 編碼後的訊息)。
type Broadcast = (u64, Option<String>, Arc<Vec<u8>>);

struct Room {
    data: Mutex<RoomData>,
    tx: broadcast::Sender<Broadcast>,
}

/// room 的正本：明文（伺服器有完整的 Workspace）或 E2EE（只有密文）。
#[allow(clippy::large_enum_variant)] // 每個 room 只有一份，不值得多一層 Box
pub(crate) enum RoomData {
    Plain(Workspace),
    Sealed(SealedRoom),
}

impl Room {
    fn lock(&self) -> std::sync::MutexGuard<'_, RoomData> {
        self.data.lock().unwrap_or_else(|p| p.into_inner())
    }
}

fn not_plain() -> sd_core::Error {
    sd_core::Error::Invalid("端對端加密的工作區，伺服器看不到內容".into())
}

impl RoomData {
    fn list_blobs(&mut self) -> sd_core::Result<Vec<String>> {
        match self {
            RoomData::Plain(ws) => ws.list_blobs(),
            RoomData::Sealed(r) => r.store.list_blobs(),
        }
    }
    fn get_blob(&mut self, id: &str) -> sd_core::Result<Option<(String, Vec<u8>)>> {
        match self {
            RoomData::Plain(ws) => ws.get_blob(id),
            RoomData::Sealed(r) => Ok(r.store.get_blob(id)?.map(|d| ("application/octet-stream".to_owned(), d))),
        }
    }
    fn has_blob(&mut self, id: &str) -> sd_core::Result<bool> {
        match self {
            RoomData::Plain(ws) => ws.has_blob(id),
            RoomData::Sealed(r) => r.store.has_blob(id),
        }
    }
    /// 明文：ID 必須是內容的 SHA-256。E2EE：ID 由客戶端決定（加密過的內容沒辦法驗證）。
    fn put_blob(&mut self, id: &str, data: &[u8], mime: &str) -> Result<(), String> {
        match self {
            RoomData::Plain(ws) => {
                if blob_id(data) != id {
                    return Err("內容跟 blob ID（SHA-256）不符".into());
                }
                ws.put_blob(data, mime).map(|_| ()).map_err(|e| e.to_string())
            }
            RoomData::Sealed(r) => r.store.put_blob(id, data).map_err(|e| e.to_string()),
        }
    }
}

/// 給 WebSocket 連線的通知：權限改了。
enum Control {
    /// 角色或單篇權限可能變了：重新查。
    Recompute,
    /// 不能再連了（被移除、token 失效）。
    Close { code: &'static str, message: &'static str },
}

/// 連線中的使用者（權限改變時要通知）。
struct Conn {
    room: String,
    user_id: String,
    token_hash: String,
    ctl: mpsc::UnboundedSender<Control>,
}

pub struct Relay {
    data: PathBuf,
    pub accounts: Accounts,
    rooms: Mutex<HashMap<String, Arc<Room>>>,
    next_conn: AtomicU64,
    conns: Mutex<HashMap<u64, Conn>>,
    /// 正在處理的分段上傳（`room/id`）：同一個 blob 同時只讓一個請求寫。
    uploading: Mutex<HashSet<String>>,
    /// 每個明文 room 收到幾次修改（轉換成 E2EE 時，用來確認轉換期間沒有人改過）。
    writes: Mutex<HashMap<String, u64>>,
    /// 正在轉換成 E2EE 的 room：開始時的修改次數。
    converting: Mutex<HashMap<String, u64>>,
    /// 寄 magic link 的方式（沒設定就不提供）。
    mailer: Mutex<Option<magic::Mailer>>,
    /// 對外的網址（magic link 用；沒設定就用請求的 Host）。
    public_url: Mutex<Option<String>>,
}

impl Relay {
    pub fn new(data: PathBuf, registration: Registration) -> Result<Arc<Self>, String> {
        std::fs::create_dir_all(&data).map_err(|e| format!("無法建立資料夾 {}：{e}", data.display()))?;
        let accounts = Accounts::open(&data.join("accounts.sqlite"), registration)?;
        Ok(Arc::new(Self {
            data,
            accounts,
            rooms: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            conns: Mutex::new(HashMap::new()),
            uploading: Mutex::new(HashSet::new()),
            writes: Mutex::new(HashMap::new()),
            converting: Mutex::new(HashMap::new()),
            mailer: Mutex::new(None),
            public_url: Mutex::new(None),
        }))
    }

    /// 讀 room 的檔案樹做一件事（給 API 用：檢查要分享的節點存在、算訪客看得到的頁面）。
    pub(crate) fn with_tree<T>(&self, room: &str, f: impl FnOnce(&mut Workspace) -> T) -> Result<T, String> {
        let r = self.room(room)?;
        let out = match &mut *r.lock() {
            RoomData::Plain(ws) => Ok(f(ws)),
            RoomData::Sealed(_) => Err(not_plain().to_string()),
        };
        self.release(room, &r);
        out
    }

    /// 某個人能存取的文件（給 API 用：訪客的側欄）。明文用檔案樹算，E2EE 用權限索引算。
    pub(crate) fn access_of(&self, room: &str, role: Option<Role>, grants: &[(String, Role)]) -> Result<Access, String> {
        if self.accounts.generation(room).map_err(|e| e.message)? > 0 {
            return Ok(Access::compute_index(&self.accounts.index(room).map_err(|e| e.message)?, role, grants));
        }
        self.with_tree(room, |ws| Access::compute(ws, role, grants))
    }

    /// 節點在不在（分享前檢查）。E2EE 的 Relay 看不到檔案樹，權限索引也可能還沒更新（剛建立的頁面），只檢查 ID 的格式：
    /// 索引只決定送哪些密文，訪客拿不到金鑰的文件還是解不開。
    pub(crate) fn has_node(&self, room: &str, id: &str) -> bool {
        if self.accounts.generation(room).unwrap_or(0) > 0 {
            return is_valid_doc_id(id);
        }
        self.node(room, id).is_some()
    }

    /// 檔案樹裡的某個節點（kind, title）。
    pub(crate) fn node(&self, room: &str, id: &str) -> Option<(sd_core::schema::NodeKind, String)> {
        self.with_tree(room, |ws| {
            ws.doc(sd_core::schema::WORKSPACE_DOC).ok().and_then(|d| sd_core::schema::read_nodes(d).into_iter().find(|n| n.id == id)).map(|n| (n.kind, n.title))
        })
        .ok()
        .flatten()
    }

    /// 把帳號的權限變動轉給連線中的人（每次 API 修改之後呼叫）。
    pub fn notify(&self) {
        let changes = self.accounts.take_changes();
        if changes.is_empty() {
            return;
        }
        let conns = self.conns.lock().unwrap_or_else(|p| p.into_inner());
        for c in changes {
            for conn in conns.values() {
                let msg = match &c {
                    // 被移除時如果還有分享給他的頁面，就變成訪客；都沒有了 Recompute 會斷線
                    Change::Role { room, user_id, .. } if *room == conn.room && *user_id == conn.user_id => Control::Recompute,
                    Change::Grants { room } if *room == conn.room => Control::Recompute,
                    Change::Rekey { room } if *room == conn.room => Control::Close { code: "rekey", message: "工作區的金鑰換了，重新連線" },
                    Change::Token { hash } if *hash == conn.token_hash => Control::Close { code: "auth", message: "已經登出，請重新登入" },
                    _ => continue,
                };
                let _ = conn.ctl.send(msg);
            }
        }
    }

    fn room(&self, id: &str) -> Result<Arc<Room>, String> {
        let mut rooms = self.rooms.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(r) = rooms.get(id) {
            return Ok(r.clone());
        }
        std::fs::create_dir_all(&self.data).map_err(|e| format!("無法建立資料夾：{e}"))?;
        let data = if self.accounts.generation(id).map_err(|e| e.message)? > 0 {
            RoomData::Sealed(SealedRoom::new(Box::new(SqliteSealedStore::open(self.sealed_path(id)).map_err(|e| e.to_string())?)))
        } else {
            RoomData::Plain(Workspace::open(Box::new(SqliteStore::open(self.data.join(format!("{id}.db"))).map_err(|e| e.to_string())?)))
        };
        let (tx, _) = broadcast::channel(BROADCAST_CAPACITY);
        let room = Arc::new(Room { data: Mutex::new(data), tx });
        rooms.insert(id.to_owned(), room.clone());
        Ok(room)
    }

    /// 設定寄 magic link 的方式（命令列的 --mail-command / --mail-dir）。
    pub fn set_mailer(&self, mailer: Option<magic::Mailer>) {
        *self.mailer.lock().unwrap_or_else(|p| p.into_inner()) = mailer;
    }

    /// 設定對外的網址，例如 `https://relay.example.com`（magic link 的連結用）。
    pub fn set_public_url(&self, url: Option<String>) {
        *self.public_url.lock().unwrap_or_else(|p| p.into_inner()) = url.map(|u| u.trim_end_matches('/').to_owned());
    }

    pub(crate) fn mailer(&self) -> Option<magic::Mailer> {
        self.mailer.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub(crate) fn public_url(&self) -> Option<String> {
        self.public_url.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub(crate) fn data_dir(&self) -> &std::path::Path {
        &self.data
    }

    pub(crate) fn converting(&self, room: &str, since: Option<u64>) {
        let mut m = self.converting.lock().unwrap_or_else(|p| p.into_inner());
        match since {
            Some(n) => m.insert(room.to_owned(), n),
            None => m.remove(room),
        };
    }

    pub(crate) fn converting_since(&self, room: &str) -> Option<u64> {
        self.converting.lock().unwrap_or_else(|p| p.into_inner()).get(room).copied()
    }

    fn wrote(&self, room: &str) {
        *self.writes.lock().unwrap_or_else(|p| p.into_inner()).entry(room.to_owned()).or_default() += 1;
    }

    pub(crate) fn writes(&self, room: &str) -> u64 {
        self.writes.lock().unwrap_or_else(|p| p.into_inner()).get(room).copied().unwrap_or(0)
    }

    /// 把 room 從記憶體拿掉（轉換成 E2EE 之後，下次用到時重新打開成新的格式）。
    pub(crate) fn evict(&self, id: &str) {
        self.rooms.lock().unwrap_or_else(|p| p.into_inner()).remove(id);
    }

    /// 斷開某個 room 的所有連線（不是錯誤：客戶端會重連）。
    pub(crate) fn kick(&self, room: &str, code: &'static str, message: &'static str) {
        for c in self.conns.lock().unwrap_or_else(|p| p.into_inner()).values() {
            if c.room == room {
                let _ = c.ctl.send(Control::Close { code, message });
            }
        }
    }

    pub(crate) fn sealed_path(&self, id: &str) -> PathBuf {
        self.data.join(format!("{id}.e2ee.db"))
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

    /// 所有存在磁碟上的 room。
    fn room_ids(&self) -> Vec<String> {
        let Ok(dir) = std::fs::read_dir(&self.data) else { return vec![] };
        let mut ids: Vec<String> = dir
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".db")).map(str::to_owned))
            .filter(|id| is_valid_doc_id(id))
            .collect();
        ids.sort();
        ids
    }

    /// 清掉每個 room 裡沒人用的 blob（規則見 `sd_core::gc`），以及太久沒動的分段上傳暫存檔。
    /// `now_ms` 是現在的時間（毫秒），`grace_ms` 通常是 [`sd_core::gc::BLOB_GRACE_MS`]。回傳每個 room 的結果。
    pub fn gc_all(&self, now_ms: i64, grace_ms: i64) -> Vec<(String, Result<sd_core::gc::BlobGcReport, String>)> {
        let mut out = vec![];
        for id in self.room_ids() {
            // 已經轉成 E2EE 的 room：明文的檔案是轉換時沒刪掉的（例如 Windows 上還開著），現在刪
            if self.accounts.generation(&id).unwrap_or(0) > 0 {
                convert::remove_plain_files(&self.data, &id);
                continue;
            }
            let r = match self.room(&id) {
                Ok(room) => {
                    let res = match &mut *room.lock() {
                        RoomData::Plain(ws) => ws.gc_blobs(now_ms, grace_ms).map_err(|e| e.to_string()),
                        RoomData::Sealed(_) => Err(not_plain().to_string()),
                    };
                    self.release(&id, &room);
                    res
                }
                Err(e) => Err(e),
            };
            out.push((id, r));
        }
        self.clean_uploads(STALE_UPLOAD);
        out
    }

    fn uploads_dir(&self) -> PathBuf {
        self.data.join("uploads")
    }

    fn part_path(&self, room: &str, id: &str) -> PathBuf {
        self.uploads_dir().join(format!("{room}.{id}.part"))
    }

    /// 刪掉超過 `older_than` 沒動的分段上傳暫存檔（正在傳的不動）。
    fn clean_uploads(&self, older_than: Duration) {
        let Ok(dir) = std::fs::read_dir(self.uploads_dir()) else { return };
        let busy = self.uploading.lock().unwrap_or_else(|p| p.into_inner()).clone();
        for e in dir.filter_map(|e| e.ok()) {
            let name = e.file_name().to_string_lossy().into_owned();
            let Some(key) = name.strip_suffix(".part").and_then(|k| k.rsplit_once('.')).map(|(r, i)| format!("{r}/{i}")) else { continue };
            let age = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).unwrap_or_default();
            if age >= older_than && !busy.contains(&key) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

/// 拿著的期間，同一個 blob 的其他分段上傳請求會收到 409。
struct UploadLock<'a> {
    relay: &'a Relay,
    key: String,
}

impl<'a> UploadLock<'a> {
    fn try_new(relay: &'a Relay, room: &str, id: &str) -> Option<Self> {
        let key = format!("{room}/{id}");
        relay.uploading.lock().unwrap_or_else(|p| p.into_inner()).insert(key.clone()).then_some(Self { relay, key })
    }
}

impl Drop for UploadLock<'_> {
    fn drop(&mut self) {
        self.relay.uploading.lock().unwrap_or_else(|p| p.into_inner()).remove(&self.key);
    }
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn router(relay: Arc<Relay>) -> Router {
    Router::new()
        .route("/", get(|| async { concat!("share-doc relay ", env!("CARGO_PKG_VERSION"), "\n") }))
        .route("/healthz", get(|| async { "ok" }))
        .route("/sync", get(upgrade))
        .route("/blob/{room}", get(list_blobs))
        .route("/blob/{room}/{id}", get(get_blob).put(put_blob).delete(delete_blob))
        .route("/blob/{room}/{id}/upload", get(upload_status).merge(put(put_chunk).layer(DefaultBodyLimit::max(MAX_CHUNK))))
        .merge(api::routes())
        .merge(convert::routes())
        .layer(DefaultBodyLimit::max(MAX_PUT))
        .layer(axum::middleware::from_fn(cors))
        .with_state(relay)
}

/// Web 版從別的網址（App 本身）呼叫 API，需要 CORS。登入用 `Authorization` 標頭（不用 cookie），所以可以開放任何來源。
async fn cors(req: Request, next: Next) -> Response {
    let preflight = req.method() == Method::OPTIONS;
    let mut res = if preflight { StatusCode::NO_CONTENT.into_response() } else { next.run(req).await };
    let h = res.headers_mut();
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, PUT, POST, PATCH, DELETE, OPTIONS"));
    h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Content-Type, Authorization"));
    h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    res
}

fn bad(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, msg.into()).into_response()
}

/// `Authorization: Bearer <token>` 裡的 token。
pub(crate) fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::AUTHORIZATION)?.to_str().ok()?.strip_prefix("Bearer ").map(str::trim).filter(|t| !t.is_empty())
}

/// 登入的使用者；沒有或無效的 token 回 401。
pub(crate) fn signed_in(relay: &Relay, headers: &HeaderMap) -> Result<(User, String), Response> {
    let token = bearer(headers).ok_or_else(|| api::error(&auth::AuthError { code: "unauthorized", message: "需要登入".into() }))?;
    let user = relay.accounts.authenticate(token).ok_or_else(|| api::error(&auth::AuthError { code: "unauthorized", message: "登入已失效，請重新登入".into() }))?;
    Ok((user, token.to_owned()))
}

/// 這個人在 room 至少要有 `need` 的權限（room 還沒有主人時由他認領）。
fn room_access(relay: &Relay, headers: &HeaderMap, room: &str, need: Role) -> Result<Role, Response> {
    if !is_valid_doc_id(room) {
        return Err(bad(StatusCode::BAD_REQUEST, "room ID 只能有英數字、-、_、:"));
    }
    let (user, _) = signed_in(relay, headers)?;
    // 訪客（只有單篇權限）也能讀那個 room 的 blob：ID 是內容雜湊，只有在分享的頁面裡看到才知道
    let (ws_role, grants) = relay.accounts.access_full(room, &user).map_err(|e| api::error(&e))?;
    let role = ws_role.max(grants.iter().map(|(_, r)| *r).max()).unwrap_or(Role::Viewer);
    if role < need {
        return Err(api::error(&auth::AuthError { code: "forbidden", message: "你只能檢視這個工作區".into() }));
    }
    Ok(role)
}

/// 對某個 room 的正本做一件事（沒有 WebSocket 連線時，做完就從記憶體卸下）。
fn with_room<T>(relay: &Relay, room: &str, f: impl FnOnce(&mut RoomData) -> sd_core::Result<T>) -> Result<T, Response> {
    if !is_valid_doc_id(room) {
        return Err(bad(StatusCode::BAD_REQUEST, "room ID 只能有英數字、-、_、:"));
    }
    let r = relay.room(room).map_err(|e| bad(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    let out = f(&mut r.lock());
    relay.release(room, &r);
    out.map_err(|e| bad(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

async fn list_blobs(State(relay): State<Arc<Relay>>, Path(room): Path<String>, headers: HeaderMap) -> Response {
    if let Err(r) = room_access(&relay, &headers, &room, Role::Viewer) {
        return r;
    }
    match with_room(&relay, &room, |ws| ws.list_blobs()) {
        Ok(ids) => ([(header::CONTENT_TYPE, "application/json")], format!("[{}]", ids.iter().map(|i| format!("\"{i}\"")).collect::<Vec<_>>().join(","))).into_response(),
        Err(r) => r,
    }
}

async fn get_blob(State(relay): State<Arc<Relay>>, Path((room, id)): Path<(String, String)>, headers: HeaderMap) -> Response {
    if !is_valid_blob_id(&id) {
        return bad(StatusCode::BAD_REQUEST, "blob ID 是 64 個十六進位字元");
    }
    if let Err(r) = room_access(&relay, &headers, &room, Role::Viewer) {
        return r;
    }
    match with_room(&relay, &room, |ws| ws.get_blob(&id)) {
        Ok(Some((mime, data))) => {
            let mime = HeaderValue::from_str(&mime).unwrap_or(HeaderValue::from_static("application/octet-stream"));
            // 內容定址：同一個 ID 的內容永遠不變（要登入才拿得到，所以不讓共用快取存）
            ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=31536000, immutable"))], data).into_response()
        }
        Ok(None) => bad(StatusCode::NOT_FOUND, "沒有這個 blob"),
        Err(r) => r,
    }
}

async fn put_blob(State(relay): State<Arc<Relay>>, Path((room, id)): Path<(String, String)>, headers: HeaderMap, body: Bytes) -> Response {
    if !is_valid_blob_id(&id) {
        return bad(StatusCode::BAD_REQUEST, "blob ID 是 64 個十六進位字元");
    }
    if let Err(r) = room_access(&relay, &headers, &room, Role::Editor) {
        return r;
    }
    let mime = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).filter(|m| m.len() <= 100 && !m.is_empty()).unwrap_or("application/octet-stream").to_owned();
    match with_room(&relay, &room, |d| Ok(d.put_blob(&id, &body, &mime))) {
        Ok(Ok(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(Err(e)) => bad(StatusCode::BAD_REQUEST, e),
        Err(r) => r,
    }
}

/// 刪掉一個 blob（只有 E2EE 的 room：伺服器看不到誰在用，由客戶端判斷沒人用了再刪）。
async fn delete_blob(State(relay): State<Arc<Relay>>, Path((room, id)): Path<(String, String)>, headers: HeaderMap) -> Response {
    if let Err(r) = check_ids(&room, &id) {
        return r;
    }
    if let Err(r) = room_access(&relay, &headers, &room, Role::Editor) {
        return r;
    }
    match with_room(&relay, &room, |d| match d {
        RoomData::Sealed(r) => r.store.delete_blob(&id).map(Some),
        RoomData::Plain(_) => Ok(None),
    }) {
        Ok(Some(_)) => StatusCode::NO_CONTENT.into_response(),
        Ok(None) => bad(StatusCode::METHOD_NOT_ALLOWED, "明文的工作區由伺服器自己清掉沒人用的 blob"),
        Err(r) => r,
    }
}

fn upload_json(status: StatusCode, offset: u64, done: bool) -> Response {
    (status, [(header::CONTENT_TYPE, "application/json")], format!("{{\"offset\":{offset},\"done\":{done}}}")).into_response()
}

fn check_ids(room: &str, id: &str) -> Result<(), Response> {
    if !is_valid_doc_id(room) {
        return Err(bad(StatusCode::BAD_REQUEST, "room ID 只能有英數字、-、_、:"));
    }
    if !is_valid_blob_id(id) {
        return Err(bad(StatusCode::BAD_REQUEST, "blob ID 是 64 個十六進位字元"));
    }
    Ok(())
}

/// 分段上傳：已經收到多少（blob 已經在的話 `done: true`）。
async fn upload_status(State(relay): State<Arc<Relay>>, Path((room, id)): Path<(String, String)>, headers: HeaderMap) -> Response {
    if let Err(r) = check_ids(&room, &id) {
        return r;
    }
    if let Err(r) = room_access(&relay, &headers, &room, Role::Editor) {
        return r;
    }
    match with_room(&relay, &room, |ws| ws.has_blob(&id)) {
        Ok(true) => upload_json(StatusCode::OK, 0, true),
        Ok(false) => upload_json(StatusCode::OK, std::fs::metadata(relay.part_path(&room, &id)).map_or(0, |m| m.len()), false),
        Err(r) => r,
    }
}

fn query_u64(q: &str, key: &str) -> Option<u64> {
    q.split('&').find_map(|kv| kv.strip_prefix(key)?.strip_prefix('=')?.parse().ok())
}

/// 分段上傳：接著已經收到的部分寫下一段；收完就驗證雜湊、存進 room。
async fn put_chunk(State(relay): State<Arc<Relay>>, Path((room, id)): Path<(String, String)>, RawQuery(q): RawQuery, headers: HeaderMap, body: Bytes) -> Response {
    if let Err(r) = check_ids(&room, &id) {
        return r;
    }
    if let Err(r) = room_access(&relay, &headers, &room, Role::Editor) {
        return r;
    }
    let q = q.unwrap_or_default();
    let (Some(offset), Some(size)) = (query_u64(&q, "offset"), query_u64(&q, "size")) else {
        return bad(StatusCode::BAD_REQUEST, "要有 offset 和 size");
    };
    if size as usize > MAX_BLOB {
        return bad(StatusCode::PAYLOAD_TOO_LARGE, format!("檔案最大 {} MB", MAX_BLOB / 1024 / 1024));
    }
    if offset + body.len() as u64 > size {
        return bad(StatusCode::BAD_REQUEST, "超過 size");
    }
    let mime = headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).filter(|m| m.len() <= 100 && !m.is_empty()).unwrap_or("application/octet-stream").to_owned();
    // 檔案 IO、雜湊、寫進 SQLite 都是同步的，放到 blocking 執行緒
    tokio::task::spawn_blocking(move || write_chunk(&relay, &room, &id, offset, size, &mime, &body))
        .await
        .unwrap_or_else(|e| bad(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

fn write_chunk(relay: &Relay, room: &str, id: &str, offset: u64, size: u64, mime: &str, body: &[u8]) -> Response {
    let part = relay.part_path(room, id);
    let current = || std::fs::metadata(&part).map_or(0, |m| m.len());
    let Some(_lock) = UploadLock::try_new(relay, room, id) else {
        return upload_json(StatusCode::CONFLICT, current(), false);
    };
    match with_room(relay, room, |ws| ws.has_blob(id)) {
        Ok(true) => {
            let _ = std::fs::remove_file(&part);
            return upload_json(StatusCode::OK, size, true);
        }
        Ok(false) => {}
        Err(r) => return r,
    }
    let have = current();
    if have != offset {
        return upload_json(StatusCode::CONFLICT, have, false);
    }
    let io = |e: std::io::Error| bad(StatusCode::INTERNAL_SERVER_ERROR, format!("寫入暫存檔失敗：{e}"));
    if let Err(e) = std::fs::create_dir_all(relay.uploads_dir()) {
        return io(e);
    }
    let written = std::fs::OpenOptions::new().create(true).append(true).open(&part).and_then(|mut f| f.write_all(body).and_then(|_| f.sync_data()));
    if let Err(e) = written {
        // 寫到一半失敗：截回原本的長度，讓客戶端從 offset 重傳
        let _ = std::fs::OpenOptions::new().write(true).open(&part).and_then(|f| f.set_len(offset));
        return io(e);
    }
    let have = offset + body.len() as u64;
    if have < size {
        return upload_json(StatusCode::OK, have, false);
    }
    // 收完了：驗證、存進 room、刪掉暫存檔（不管成功與否，內容不對就要整個重傳）
    let data = std::fs::read(&part);
    let _ = std::fs::remove_file(&part);
    let data = match data {
        Ok(d) => d,
        Err(e) => return io(e),
    };
    match with_room(relay, room, |d| Ok(d.put_blob(id, &data, mime))) {
        Ok(Ok(())) => upload_json(StatusCode::OK, size, true),
        Ok(Err(e)) => bad(StatusCode::BAD_REQUEST, format!("{e}，請重新上傳")),
        Err(r) => r,
    }
}

/// 在 listener 上提供服務，直到 shutdown 完成。也會定期清掉沒人用的 blob（[`GC_INTERVAL`]）。
pub async fn serve(listener: TcpListener, relay: Arc<Relay>, shutdown: impl std::future::Future<Output = ()> + Send + 'static) -> std::io::Result<()> {
    let gc = {
        let relay = relay.clone();
        tokio::spawn(async move {
            // 啟動一分鐘後先清一次，之後每 GC_INTERVAL 一次
            tokio::time::sleep(Duration::from_secs(60)).await;
            loop {
                let r = relay.clone();
                if let Ok(results) = tokio::task::spawn_blocking(move || r.gc_all(now_ms(), sd_core::gc::BLOB_GRACE_MS)).await {
                    for (room, res) in results {
                        match res {
                            Ok(rep) if !rep.deleted.is_empty() => eprintln!("[relay] {room}：清掉 {} 個沒人用的 blob（{:.1} MB）", rep.deleted.len(), rep.freed / 1048576.0),
                            Ok(_) => {}
                            Err(e) => eprintln!("[relay] {room}：清理 blob 失敗：{e}"),
                        }
                    }
                }
                tokio::time::sleep(GC_INTERVAL).await;
            }
        })
    };
    let out = axum::serve(listener, router(relay).into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(shutdown).await;
    gc.abort();
    out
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

/// awareness payload 裡的文件 ID（格式見 packages/host-api/src/presence.ts：varuint 格式版本、varuint 旗標、varString 文件 ID…）。
fn presence_doc(payload: &[u8]) -> Option<String> {
    use yrs::encoding::read::{Cursor, Read};
    let mut c = Cursor::new(payload);
    let _format: u32 = c.read_var().ok()?;
    let _flags: u32 = c.read_var().ok()?;
    c.read_string().ok().map(str::to_owned)
}

/// 回覆是哪份文件的（SyncStep1 / SyncStep2）。
fn reply_doc(m: &Message) -> Option<&str> {
    match m {
        Message::SyncStep1 { doc, .. } | Message::SyncStep2 { doc, .. } | Message::Update { doc, .. } => Some(doc),
        _ => None,
    }
}

/// 轉播的訊息是不是文件的修改（awareness 不會讓權限改變）。
fn is_update(data: &[u8]) -> bool {
    matches!(Message::decode(data), Ok(Message::Update { .. }))
}

type Sink = futures_util::stream::SplitSink<WebSocket, WsMessage>;

/// 重新計算能存取的文件。變了就送新的 Access；新看得到的文件送完整內容（例如分享的資料夾底下多了一篇）。
/// 回傳 false = 什麼都看不到了，連線要結束。
async fn refresh(sink: &mut Sink, relay: &Relay, room_id: &str, room: &Room, access: &mut Access, role: Option<Role>, grants: &[(String, Role)]) -> Result<bool, String> {
    let index = if matches!(*room.lock(), RoomData::Sealed(_)) { Some(relay.accounts.index(room_id).map_err(|e| e.message)?) } else { None };
    let (next, fresh) = 'compute: {
        let mut data = room.lock();
        let ws = match &mut *data {
            RoomData::Plain(ws) => ws,
            // E2EE：依客戶端上傳的權限索引算；新看得到的文件送密文，變成可以寫的送 PullDone（客戶端據此送出之前沒送的修改）
            RoomData::Sealed(r) => {
                let next = Access::compute_index(index.as_deref().unwrap_or_default(), role, grants);
                let fresh_docs: HashSet<String> = r.store.docs().unwrap_or_default().into_iter().filter(|d| next.can_read(d) && !access.can_read(d)).collect();
                let mut fresh: Vec<Message> = if fresh_docs.is_empty() {
                    vec![]
                } else {
                    r.pull(&[], |d| fresh_docs.contains(d)).unwrap_or_default().into_iter().filter(|m| !matches!(m, Message::PullDone)).collect()
                };
                let upgraded = next.workspace.is_some_and(Role::can_write) && !access.workspace.is_some_and(Role::can_write)
                    || next.docs.keys().any(|d| next.can_write(d) && !access.can_write(d));
                if upgraded {
                    fresh.push(Message::PullDone);
                }
                break 'compute (next, fresh);
            }
        };
        let next = Access::compute(ws, role, grants);
        let mut fresh = vec![];
        if next.guest() {
            for doc in next.docs.keys().filter(|d| !access.can_read(d)) {
                if let Ok(o) = ws.sync_handle(Message::SyncStep1 { doc: doc.clone(), sv: vec![] }) {
                    fresh.extend(o.replies);
                }
            }
        }
        // 變成可以寫的文件：請客戶端把我們缺的補送上來（之前被拒絕的修改還在客戶端，不補的話之後的修改會接不上）
        let docs: Vec<String> = if next.workspace.is_some_and(Role::can_write) && !access.workspace.is_some_and(Role::can_write) {
            ws.list_docs().unwrap_or_default()
        } else {
            next.docs.keys().cloned().collect()
        };
        for doc in docs.iter().filter(|d| next.can_write(d) && !access.can_write(d)) {
            if let Ok(m) = ws.sync_step1(doc) {
                fresh.push(m);
            }
        }
        (next, fresh)
    };
    if next.is_empty() {
        let _ = sink.send(error("forbidden", "你已經沒有這個工作區的權限")).await;
        return Ok(false);
    }
    let changed = next != *access;
    *access = next;
    if changed {
        sink.send(WsMessage::Binary(access.message().encode().into())).await.map_err(|e| e.to_string())?;
    }
    for m in fresh {
        sink.send(WsMessage::Binary(m.encode().into())).await.map_err(|e| e.to_string())?;
    }
    Ok(true)
}

/// E2EE room 收到的一則訊息：回傳（要回給這條連線的, 要轉播的（文件 ID, 編碼好的訊息））或錯誤（code, 訊息）。
#[allow(clippy::type_complexity)]
fn sealed_message(room: &Room, access: &Access, user: &User, generation: u32, msg: Message) -> Result<(Vec<Vec<u8>>, Option<(String, Vec<u8>)>), (&'static str, String)> {
    let mut data = room.lock();
    let RoomData::Sealed(r) = &mut *data else { unreachable!() };
    let rejected = |e: sd_core::Error| ("rejected", e.to_string());
    match msg {
        Message::Pull { docs } => {
            let out = r.pull(&docs, |d| access.can_read(d)).map_err(rejected)?;
            Ok((out.iter().map(Message::encode).collect(), None))
        }
        Message::Push { doc, id, sealed } => {
            if !access.can_write(&doc) {
                return Err(if access.can_read(&doc) { ("read-only", "你只能檢視這份文件，修改沒有儲存".into()) } else { ("forbidden-doc", "你沒有這份文件的權限".into()) });
            }
            let (seq, pending) = r.push(&doc, sealed, &user.id, generation).map_err(|e| ("stale-key", e.to_string()))?;
            let entry = r.store.entries_after(&doc, seq - 1).map_err(rejected)?;
            let ack = Message::Ack { id, doc: doc.clone(), seq, pending }.encode();
            let entries = Message::Entries { doc: doc.clone(), snapshot: None, entries: entry, pending }.encode();
            Ok((vec![ack], Some((doc, entries))))
        }
        Message::Snapshot { doc, upto, sealed } => {
            if !access.can_write(&doc) {
                return Err(("read-only", "你只能檢視這份文件".into()));
            }
            r.snapshot(&doc, upto, sealed, &user.id, generation).map_err(rejected)?;
            Ok((vec![], None))
        }
        _ => Err(("bad-message", "端對端加密的工作區要用 Pull / Push（協定 v3）".into())),
    }
}

/// 等下一則 binary 訊息（給握手用）。
async fn next_binary(stream: &mut futures_util::stream::SplitStream<WebSocket>, what: &str) -> Result<Bytes, String> {
    match tokio::time::timeout(HELLO_TIMEOUT, stream.next()).await {
        Ok(Some(Ok(WsMessage::Binary(b)))) => Ok(b),
        Ok(_) => Err(format!("沒有收到 {what}")),
        Err(_) => Err(format!("等 {what} 逾時")),
    }
}

async fn connection(socket: WebSocket, relay: Arc<Relay>) -> Result<(), String> {
    let (mut sink, mut stream) = socket.split();

    // ── 第一則訊息必須是 Hello ──
    let first = next_binary(&mut stream, "Hello").await?;
    let (room_id, version) = match Message::decode(&first) {
        Ok(Message::Hello { min, max, room, .. }) => {
            let Some(v) = negotiate(min, max) else {
                let _ = sink.send(error("version", format!("伺服器支援協定 {}–{}，請更新 App", sd_core::sync::MIN_PROTOCOL_VERSION, sd_core::sync::PROTOCOL_VERSION))).await;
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

    // ── 接著是 Auth：檢查登入和權限 ──
    let second = next_binary(&mut stream, "Auth").await?;
    let Ok(Message::Auth { token }) = Message::decode(&second) else {
        let _ = sink.send(error("auth", "需要登入")).await;
        return Err("Hello 之後不是 Auth".into());
    };
    let Some(user) = relay.accounts.authenticate(&token) else {
        let _ = sink.send(error("auth", "登入已失效，請重新登入")).await;
        return Err("token 無效".into());
    };
    let (mut role, mut grants) = match relay.accounts.access_full(&room_id, &user) {
        Ok(r) => r,
        Err(e) => {
            let _ = sink.send(error(if e.code == "forbidden" { "forbidden" } else { "internal" }, e.message.clone())).await;
            return Err(format!("{} 不能進 {room_id}：{e}", user.email));
        }
    };

    let room = relay.room(&room_id)?;
    let generation = relay.accounts.generation(&room_id).unwrap_or(0);
    let sealed = matches!(*room.lock(), RoomData::Sealed(_));
    if sealed && version < 3 {
        let _ = sink.send(error("version", "這個工作區已經開啟端對端加密，請更新 App")).await;
        relay.release(&room_id, &room);
        return Err("E2EE 的 room 需要協定 v3".into());
    }
    // 能存取哪些文件（單篇權限）：連上時算一次，檔案樹、資料庫、權限改變時重算。E2EE 的 room 沒有訪客
    let mut access = match &mut *room.lock() {
        RoomData::Plain(ws) => Access::compute(ws, role, &grants),
        RoomData::Sealed(_) => Access::compute_index(&relay.accounts.index(&room_id).unwrap_or_default(), role, &grants),
    };
    if access.is_empty() {
        let _ = sink.send(error("forbidden", "分享給你的頁面已經不在了")).await;
        relay.release(&room_id, &room);
        return Err(format!("{} 在 {room_id} 沒有能看的頁面", user.email));
    }
    let me = relay.next_conn.fetch_add(1, Ordering::Relaxed);
    let (ctl_tx, mut ctl) = mpsc::unbounded_channel();
    relay.conns.lock().unwrap_or_else(|p| p.into_inner()).insert(
        me,
        Conn { room: room_id.clone(), user_id: user.id.clone(), token_hash: auth::token_hash(&token), ctl: ctl_tx },
    );
    let mut rx = room.tx.subscribe();
    let welcome = async {
        sink.send(WsMessage::Binary(Message::Welcome { version, room: room_id.clone() }.encode().into())).await?;
        sink.send(WsMessage::Binary(access.message().encode().into())).await?;
        if version >= 3 {
            sink.send(WsMessage::Binary(Message::Mode { generation }.encode().into())).await?;
        }
        Ok::<(), axum::Error>(())
    };
    if let Err(e) = welcome.await {
        relay.conns.lock().unwrap_or_else(|p| p.into_inner()).remove(&me);
        relay.release(&room_id, &room);
        return Err(e.to_string());
    }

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
                match &msg {
                    Message::Awareness { payload } => {
                        // 游標只轉給看得到那份文件的人
                        let doc = presence_doc(payload);
                        if doc.as_deref().is_none_or(|d| access.can_read(d)) {
                            let _ = room.tx.send((me, doc, Arc::new(data.to_vec())));
                        }
                        continue;
                    }
                    _ if sealed => {
                        match sealed_message(&room, &access, &user, generation, msg) {
                            Ok((replies, broadcast)) => {
                                if let Some((doc, data)) = broadcast {
                                    let _ = room.tx.send((me, Some(doc), Arc::new(data)));
                                }
                                let mut failed = None;
                                for r in replies {
                                    if let Err(e) = sink.send(WsMessage::Binary(r.into())).await {
                                        failed = Some(e.to_string());
                                        break;
                                    }
                                }
                                if let Some(e) = failed {
                                    break Err(e);
                                }
                            }
                            Err((code, message)) => {
                                if let Err(e) = sink.send(error(code, message)).await {
                                    break Err(e.to_string());
                                }
                            }
                        }
                        continue;
                    }
                    Message::SyncStep1 { doc, .. } if !access.can_read(doc) => continue,
                    Message::Update { doc, .. } | Message::SyncStep2 { doc, .. } if !access.can_write(doc) => {
                        // 只能檢視（或根本看不到）：不套用、不轉播
                        let (code, message) = if access.can_read(doc) { ("read-only", "你只能檢視這份文件，修改沒有儲存") } else { ("forbidden-doc", "你沒有這份文件的權限") };
                        if let Err(e) = sink.send(error(code, message)).await {
                            break Err(e.to_string());
                        }
                        continue;
                    }
                    _ => {}
                }
                // 正本的修改在鎖裡同步完成（SQLite 寫入很短），不跨 await
                let outcome = match &mut *room.lock() {
                    RoomData::Plain(ws) => ws.sync_handle(msg),
                    RoomData::Sealed(_) => unreachable!("E2EE 的訊息在上面處理"),
                };
                if outcome.as_ref().is_ok_and(|o| !o.applied.is_empty()) {
                    relay.wrote(&room_id);
                }
                match outcome {
                    Ok(o) => {
                        let affected = o.applied.iter().any(|(d, _)| access.affected_by(d));
                        for (doc, update) in o.applied {
                            let _ = room.tx.send((me, Some(doc.clone()), Arc::new(Message::Update { doc, update }.encode())));
                        }
                        // Manifest 的回應只送看得到的文件
                        let mut failed = None;
                        for r in o.replies.into_iter().filter(|r| reply_doc(r).is_none_or(|d| access.can_read(d))) {
                            if let Err(e) = sink.send(WsMessage::Binary(r.encode().into())).await {
                                failed = Some(e.to_string());
                                break;
                            }
                        }
                        if let Some(e) = failed {
                            break Err(e);
                        }
                        if affected {
                            match refresh(&mut sink, &relay, &room_id, &room, &mut access, role, &grants).await {
                                Ok(true) => {}
                                Ok(false) => break Ok(()),
                                Err(e) => break Err(e),
                            }
                        }
                    }
                    Err(e) => {
                        let _ = sink.send(error("rejected", e.to_string())).await;
                    }
                }
            }
            c = ctl.recv() => match c {
                Some(Control::Recompute) => {
                    // 角色或單篇權限改了：重新查（被移除、grant 都拿掉了就斷線）
                    match relay.accounts.access_full(&room_id, &user) {
                        Ok((r, g)) => {
                            role = r;
                            grants = g;
                            match refresh(&mut sink, &relay, &room_id, &room, &mut access, role, &grants).await {
                                Ok(true) => {}
                                Ok(false) => break Ok(()),
                                Err(e) => break Err(e),
                            }
                        }
                        Err(e) => {
                            let _ = sink.send(error("forbidden", e.message)).await;
                            break Ok(());
                        }
                    }
                }
                Some(Control::Close { code, message }) => {
                    let _ = sink.send(error(code, message)).await;
                    break Ok(());
                }
                None => break Ok(()),
            },
            out = rx.recv() => match out {
                Ok((from, doc, data)) if from != me => {
                    // 看不到的文件不轉（訪客也收不到不知道是哪份文件的游標）
                    let visible = match &doc {
                        Some(d) => access.can_read(d),
                        None => !access.guest(),
                    };
                    if visible {
                        if let Err(e) = sink.send(WsMessage::Binary(data.to_vec().into())).await {
                            break Err(e.to_string());
                        }
                    }
                    // 別人改了檔案樹或資料庫：能看的文件可能變了（分享的資料夾多了一篇、資料庫多了一列）
                    if doc.as_deref().is_some_and(|d| access.affected_by(d)) && is_update(&data) {
                        match refresh(&mut sink, &relay, &room_id, &room, &mut access, role, &grants).await {
                            Ok(true) => {}
                            Ok(false) => break Ok(()),
                            Err(e) => break Err(e),
                        }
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
    relay.conns.lock().unwrap_or_else(|p| p.into_inner()).remove(&me);
    relay.release(&room_id, &room);
    result
}
