//! 把明文的 room 轉成 E2EE（單向；設計見 docs/architecture.md 6.2.2）。都只有擁有者能做。
//!
//! 1. `POST /api/rooms/{room}/e2ee/begin`：開一個空的暫存區（`<room>.staging`），記下目前收過幾次修改。
//! 2. `PUT /api/rooms/{room}/e2ee/staging/docs/{doc}`：上傳一份文件的加密快照（body 是 `Message::Snapshot` 的編碼）。
//!    `PUT /api/rooms/{room}/e2ee/staging/blobs/{id}`：上傳一個加密過的 blob。
//!    `GET /api/rooms/{room}/e2ee/staging`：已經上傳了哪些（中斷後接著傳）。
//! 3. `POST /api/rooms/{room}/e2ee/commit`（body：包給每位成員的第 1 代金鑰）：暫存區變成 `<room>.e2ee.db`，
//!    room 設成第 1 代，刪掉明文的 `<room>.db`，所有連線斷開（客戶端用 v3 重連）。
//!    begin 之後有人改過明文的內容就拒絕（客戶端重新來一次，不然那些修改只存在別人的裝置上）。
//!
//! 中途失敗或放棄：room 維持明文，暫存區下次 begin 時清掉。

use std::path::Path as FsPath;
use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use sd_core::e2ee::SealedStore;
use sd_core::sync::Message;
use sd_core::workspace::is_valid_doc_id;
use sd_storage::SqliteSealedStore;
use serde::Deserialize;
use serde_json::json;

use crate::api::error;
use crate::auth::{AuthError, Role, User};
use crate::keys::Wrap;
use crate::{signed_in, Relay};

/// 單一 blob 的上限（跟一般上傳一樣）；暫存區不支援分段上傳，比 MAX_PUT 大的用一次傳完的上限擋。
pub fn routes() -> Router<Arc<Relay>> {
    Router::new()
        .route("/api/keys", get(my_keys).put(set_account_key))
        .route("/api/keys/tokens/{id}", put(set_token_key))
        .route("/api/keys/requests", get(device_requests).post(request_device))
        .route("/api/keys/requests/{id}", get(device_result).put(approve_device).delete(cancel_device))
        .route("/api/rooms/{room}/e2ee", get(room_keys))
        .route("/api/rooms/{room}/e2ee/wrap", post(wrap_keys))
        .route("/api/rooms/{room}/e2ee/rotate", post(rotate))
        .route("/api/rooms/{room}/e2ee/index", put(put_index))
        .route("/api/rooms/{room}/e2ee/inbox-key", put(set_inbox_key))
        .route("/api/rooms/{room}/e2ee/inbox", get(inbox).post(put_inbox))
        .route("/api/rooms/{room}/e2ee/inbox/{relay}", axum::routing::delete(delete_inbox))
        .route("/api/rooms/{room}/e2ee/guests", get(guests))
        .route("/api/rooms/{room}/e2ee/guests/{user}", post(put_guest_keys))
        .route("/api/rooms/{room}/e2ee/links/{doc}", put(set_link_key))
        .route("/api/invites/{code}/e2ee", get(link_items))
        .route("/api/rooms/{room}/backup", get(backup))
        .route("/api/rooms/import", post(import).layer(axum::extract::DefaultBodyLimit::max(MAX_BACKUP)))
        .route("/api/rooms/{room}/e2ee/begin", post(begin))
        .route("/api/rooms/{room}/e2ee/staging", get(staging))
        .route("/api/rooms/{room}/e2ee/staging/docs/{doc}", put(stage_doc))
        .route("/api/rooms/{room}/e2ee/staging/blobs/{id}", put(stage_blob))
        .route("/api/rooms/{room}/e2ee/commit", post(commit))
}

fn fail(code: &'static str, message: impl Into<String>) -> AuthError {
    AuthError { code, message: message.into() }
}

/// 在 blocking 執行緒跑（SQLite、檔案操作），做完通知連線。
async fn authed<T: serde::Serialize + Send + 'static>(relay: Arc<Relay>, headers: &HeaderMap, f: impl FnOnce(&Relay, User) -> Result<T, AuthError> + Send + 'static) -> Response {
    let (user, _) = match signed_in(&relay, headers) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let r = relay.clone();
    let out = tokio::task::spawn_blocking(move || {
        let out = f(&r, user);
        r.notify();
        out
    })
    .await
    .unwrap_or_else(|e| Err(fail("internal", e.to_string())));
    match out {
        Ok(v) => Json(v).into_response(),
        Err(e) => error(&e),
    }
}

fn check_room(room: &str) -> Result<(), AuthError> {
    if is_valid_doc_id(room) { Ok(()) } else { Err(fail("bad-room", "room ID 只能有英數字、-、_、:")) }
}

/// 匯入的備份檔最大多少。
pub const MAX_BACKUP: usize = 2 * 1024 * 1024 * 1024;

// ── 備份和搬家（見 backup.rs） ──

/// 擁有者下載整個工作區的備份（SQLite 檔）。
async fn backup(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    let (user, _) = match signed_in(&relay, &headers) {
        Ok(u) => u,
        Err(r) => return r,
    };
    let r = relay.clone();
    let name = room.clone();
    match tokio::task::spawn_blocking(move || r.backup(&room, Some(&user))).await {
        Ok(Ok(data)) => (
            [
                (axum::http::header::CONTENT_TYPE, "application/vnd.share-doc.backup".to_owned()),
                (axum::http::header::CONTENT_DISPOSITION, format!("attachment; filename=\"{name}.sdbackup\"")),
            ],
            data,
        )
            .into_response(),
        Ok(Err(e)) => error(&e),
        Err(e) => error(&fail("internal", e.to_string())),
    }
}

/// 匯入備份成這台 Relay 上的新工作區（登入的人當擁有者）。`?room=` 指定新的 ID（沒給就用原本的）。
async fn import(State(relay): State<Arc<Relay>>, headers: HeaderMap, axum::extract::RawQuery(q): axum::extract::RawQuery, body: Bytes) -> Response {
    let room = q.unwrap_or_default().split('&').find_map(|kv| kv.strip_prefix("room=").map(str::to_owned));
    authed(relay, &headers, move |r, user| r.restore(&body, &user, room.as_deref())).await
}

// ── 金鑰目錄 ──

async fn my_keys(State(relay): State<Arc<Relay>>, headers: HeaderMap) -> Response {
    authed(relay, &headers, |r, user| r.accounts.my_keys(&user)).await
}

#[derive(Deserialize)]
struct AccountKeyBody {
    public: String,
    backup: String,
}

async fn set_account_key(State(relay): State<Arc<Relay>>, headers: HeaderMap, Json(b): Json<AccountKeyBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.set_account_key(&user, &b.public, &b.backup).map(|_| json!({}))).await
}

#[derive(Deserialize)]
struct DeviceRequestBody {
    public: String,
}

async fn request_device(State(relay): State<Arc<Relay>>, headers: HeaderMap, Json(b): Json<DeviceRequestBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.request_device(&user, &b.public).map(|id| json!({ "id": id }))).await
}

async fn device_requests(State(relay): State<Arc<Relay>>, headers: HeaderMap) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.device_requests(&user)).await
}

#[derive(Deserialize)]
struct ApproveBody {
    sealed: String,
}

async fn approve_device(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(id): Path<String>, Json(b): Json<ApproveBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.approve_device(&user, &id, &b.sealed).map(|_| json!({}))).await
}

async fn device_result(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.device_result(&user, &id).map(|s| json!({ "sealed": s }))).await
}

async fn cancel_device(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.cancel_device(&user, &id).map(|_| json!({}))).await
}

#[derive(Deserialize)]
struct TokenKeyBody {
    public: String,
}

async fn set_token_key(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(id): Path<String>, Json(b): Json<TokenKeyBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.set_token_key(&user, &id, &b.public).map(|_| json!({}))).await
}

async fn room_keys(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.room_keys(&room, &user)).await
}

#[derive(Deserialize)]
struct WrapBody {
    generation: u32,
    keys: Vec<Wrap>,
}

async fn wrap_keys(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>, Json(b): Json<WrapBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.wrap_keys(&room, &user, b.generation, &b.keys).map(|_| json!({}))).await
}

async fn rotate(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>, Json(b): Json<WrapBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.rotate(&room, &user, b.generation, &b.keys).map(|_| json!({}))).await
}

async fn put_index(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>, Json(b): Json<Vec<crate::keys::IndexIn>>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.put_index(&room, &user, &b).map(|_| json!({}))).await
}

#[derive(Deserialize)]
struct InboxKeyBody {
    generation: u32,
    public: String,
}

async fn set_inbox_key(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>, Json(b): Json<InboxKeyBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.set_inbox_key(&room, &user, b.generation, &b.public).map(|_| json!({}))).await
}

async fn inbox(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.inbox(&room, &user)).await
}

async fn put_inbox(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>, Json(b): Json<crate::keys::InboxItem>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.put_inbox(&room, &user, &b).map(|_| json!({}))).await
}

async fn delete_inbox(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, id)): Path<(String, String)>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.delete_inbox(&room, &user, &id).map(|_| json!({}))).await
}

#[derive(Deserialize)]
struct LinkKeyBody {
    public: String,
}

async fn set_link_key(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, doc)): Path<(String, String)>, Json(b): Json<LinkKeyBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.set_link_key(&room, &user, &doc, &b.public).map(|_| json!({}))).await
}

async fn link_items(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(code): Path<String>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.link_items(&code, &user)).await
}

async fn guests(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.guests(&room, &user)).await
}

#[derive(Deserialize)]
struct GuestKeysBody {
    public: String,
    items: Vec<crate::keys::ItemIn>,
}

async fn put_guest_keys(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, target)): Path<(String, String)>, Json(b): Json<GuestKeysBody>) -> Response {
    authed(relay, &headers, move |r, user| r.accounts.put_guest_keys(&room, &user, &target, &b.public, &b.items).map(|_| json!({}))).await
}

// ── 轉換 ──

fn staging_path(relay: &Relay, room: &str) -> std::path::PathBuf {
    relay.data_dir().join(format!("{room}.staging"))
}

/// 擁有者、而且還是明文。
fn require_convertible(r: &Relay, room: &str, user: &User) -> Result<(), AuthError> {
    check_room(room)?;
    r.accounts.require(room, user, Role::Owner)?;
    if r.accounts.generation(room)? > 0 {
        return Err(fail("already-e2ee", "這個工作區已經開啟端對端加密"));
    }
    Ok(())
}

fn open_staging(r: &Relay, room: &str) -> Result<SqliteSealedStore, AuthError> {
    SqliteSealedStore::open(staging_path(r, room)).map_err(|e| fail("internal", e.to_string()))
}

async fn begin(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    authed(relay, &headers, move |r, user| {
        require_convertible(r, &room, &user)?;
        remove_files(&staging_path(r, &room));
        open_staging(r, &room)?;
        r.converting(&room, Some(r.writes(&room)));
        Ok(json!({}))
    })
    .await
}

async fn staging(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>) -> Response {
    authed(relay, &headers, move |r, user| {
        require_convertible(r, &room, &user)?;
        let st = open_staging(r, &room)?;
        let e = |e: sd_core::Error| fail("internal", e.to_string());
        Ok(json!({ "docs": st.docs().map_err(e)?, "blobs": st.list_blobs().map_err(e)? }))
    })
    .await
}

async fn stage_doc(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, doc)): Path<(String, String)>, body: Bytes) -> Response {
    authed(relay, &headers, move |r, user| {
        require_convertible(r, &room, &user)?;
        if r.converting_since(&room).is_none() {
            return Err(fail("not-started", "請先開始轉換"));
        }
        let Ok(Message::Snapshot { doc: d, sealed, .. }) = Message::decode(&body) else { return Err(fail("bad-body", "內容要是加密的快照")) };
        if d != doc || !is_valid_doc_id(&doc) {
            return Err(fail("bad-body", "文件 ID 不符"));
        }
        let mut st = open_staging(r, &room)?;
        let mut sealed = sealed;
        sealed.author = user.id.clone();
        sealed.generation = 1;
        // 轉換時的快照當成第 1 筆，之後的紀錄從第 2 筆開始
        st.put_snapshot(&doc, 1, &sealed).map_err(|e| fail("internal", e.to_string()))?;
        Ok(json!({}))
    })
    .await
}

async fn stage_blob(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path((room, id)): Path<(String, String)>, body: Bytes) -> Response {
    authed(relay, &headers, move |r, user| {
        require_convertible(r, &room, &user)?;
        if r.converting_since(&room).is_none() {
            return Err(fail("not-started", "請先開始轉換"));
        }
        if !sd_core::blob::is_valid_blob_id(&id) {
            return Err(fail("bad-id", "blob ID 是 64 個十六進位字元"));
        }
        open_staging(r, &room)?.put_blob(&id, &body).map_err(|e| fail("internal", e.to_string()))?;
        Ok(json!({}))
    })
    .await
}

#[derive(Deserialize)]
struct CommitBody {
    keys: Vec<Wrap>,
}

async fn commit(State(relay): State<Arc<Relay>>, headers: HeaderMap, Path(room): Path<String>, Json(b): Json<CommitBody>) -> Response {
    authed(relay, &headers, move |r, user| {
        require_convertible(r, &room, &user)?;
        let Some(since) = r.converting_since(&room) else { return Err(fail("not-started", "請先開始轉換")) };
        if r.writes(&room) != since {
            r.converting(&room, None);
            return Err(fail("changed", "轉換期間有人修改了工作區，請再試一次"));
        }
        // 先把暫存區換成正式的，再改帳號資料庫（反過來的話，中途失敗會變成「E2EE 但沒有資料」）
        let staged = staging_path(r, &room);
        let target = r.sealed_path(&room);
        remove_files(&target);
        std::fs::rename(&staged, &target).map_err(|e| fail("internal", format!("無法換上加密的資料：{e}")))?;
        for ext in ["-wal", "-shm"] {
            let _ = std::fs::rename(format!("{}{ext}", staged.display()), format!("{}{ext}", target.display()));
        }
        r.accounts.enable_e2ee(&room, &user, &b.keys)?;
        r.converting(&room, None);
        // 連線中的人斷開（用 v3 重連）；明文的正本卸下並刪掉（Windows 上還開著的話，下次清理時再刪）
        r.kick(&room, "rekey", "工作區已經開啟端對端加密，重新連線");
        r.evict(&room);
        remove_plain_files(r.data_dir(), &room);
        // Windows 不能刪還開著的檔案：連線、請求結束（room 卸下）之後才刪得掉，背景再試一分鐘；還不行就等定期清理
        let plain = r.data_dir().join(format!("{room}.db"));
        if plain.exists() {
            let data = r.data_dir().to_path_buf();
            let room = room.clone();
            std::thread::spawn(move || {
                for _ in 0..60 {
                    std::thread::sleep(std::time::Duration::from_secs(1));
                    remove_plain_files(&data, &room);
                    if !plain.exists() {
                        break;
                    }
                }
            });
        }
        Ok(json!({ "generation": 1 }))
    })
    .await
}

fn remove_files(path: &FsPath) {
    for ext in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{ext}", path.display()));
    }
}

/// 刪掉明文的 `<room>.db`（轉換之後）。
pub(crate) fn remove_plain_files(data: &FsPath, room: &str) {
    remove_files(&data.join(format!("{room}.db")));
}
