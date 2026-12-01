//! 給各平台 binding（napi / wasm）用的同步引擎：同一個介面處理明文（v2 的 state vector）和 E2EE（v3 的密文紀錄）。
//!
//! 流程（傳輸由 JS 的 SyncClient 負責）：
//!
//! ```text
//! hello → auth → 收到 Welcome、Access、Mode
//!   Mode.generation == 0（或 v2 的伺服器沒有 Mode）：送 manifest()，之後跟以前一樣
//!   Mode.generation > 0：JS 拿到金鑰（HTTP）後呼叫 start_e2ee()，再送 pull()
//! 本地修改：encode_update()（E2EE 離線時也要呼叫，用來記住哪些文件有沒送出的修改）
//! ```
//!
//! 也提供金鑰管理用的函式（[`account`] 等）。私鑰只在 Rust 和 Host 端（桌面版的 main process）之間傳，不交給 UI。

use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::crypto::{self, AccountKeys, Key, PublicKeys};
use crate::e2ee::{self, Session};
use crate::sync::{Message, Outcome, Received};
use std::collections::HashMap;

use crate::{Error, Result, Workspace};

pub fn unb64(s: &str) -> Result<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(s.trim()).map_err(|_| Error::Invalid("金鑰不是合法的 base64".into()))
}

pub fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}

/// Relay 的 `GET /api/rooms/{room}/e2ee` 回應（只取用得到的欄位）。
#[derive(Debug, Deserialize)]
pub struct RoomKeysJson {
    pub generation: u32,
    #[serde(default)]
    pub mine: Vec<WrappedJson>,
    #[serde(default)]
    pub signers: Vec<SignerJson>,
    /// 訪客：包給自己的文件和圖片金鑰。
    #[serde(default)]
    pub guest: Vec<GuestItemJson>,
}

/// 訪客上傳圖片的結果：Relay 上的 ID、密文、給收件匣的紀錄（base64）。
pub struct GuestUpload {
    pub relay: String,
    pub sealed: Vec<u8>,
    pub record: String,
}

#[derive(Debug, Deserialize)]
pub struct GuestItemJson {
    pub public: String,
    pub item: String,
    pub wrapped: String,
}

/// Relay 的 `GET /api/rooms/{room}/e2ee/guests`：每位訪客的公鑰、分享給他的節點、已經包給他的 item。
#[derive(Debug, Deserialize)]
pub struct GuestJson {
    #[serde(rename = "userId")]
    pub user_id: String,
    /// 還沒設定帳號金鑰的訪客沒有公鑰，先跳過。
    pub public: Option<String>,
    pub grants: Vec<String>,
    #[serde(default)]
    pub has: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct GuestWrap {
    #[serde(rename = "userId")]
    pub user_id: String,
    pub public: String,
    pub items: Vec<ItemWrap>,
}

#[derive(Debug, Serialize)]
pub struct ItemWrap {
    pub item: String,
    pub wrapped: String,
}

/// 權限索引的一個節點（`PUT /api/rooms/{room}/e2ee/index`）。
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct IndexEntry {
    pub id: String,
    pub parent: String,
    /// folder / note / database / row
    pub kind: String,
    /// 加密的 `{title, order}`（base64；資料列沒有）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct WrappedJson {
    pub generation: u32,
    pub public: String,
    pub wrapped: String,
}

#[derive(Debug, Deserialize)]
pub struct SignerJson {
    #[serde(rename = "userId")]
    pub user_id: String,
    pub public: String,
}

#[derive(Default)]
pub struct SyncEngine {
    session: Option<Session>,
    /// 最近一次 Access 的角色可不可以寫（E2EE 的 session 晚一點才建立，先記著）。
    can_write: bool,
    /// 單篇權限可以編輯的文件。
    writable: Vec<String>,
}

/// 還沒拿到目前這一代的金鑰（還沒有人包給自己）。JS 據此顯示「等其他成員上線把金鑰給你」。
pub const NO_KEY: &str = "e2ee-no-key";

impl SyncEngine {
    pub fn new() -> Self {
        Self::default()
    }

    /// 處理伺服器送來的一則訊息。
    pub fn receive(&mut self, ws: &mut Workspace, data: &[u8]) -> Result<Received> {
        let msg = Message::decode(data)?;
        match (&mut self.session, msg) {
            (_, Message::Access { role, docs }) => {
                self.can_write = role == "owner" || role == "editor";
                self.writable = docs.iter().filter(|(_, r)| r == "owner" || r == "editor").map(|(d, _)| d.clone()).collect();
                if let Some(s) = &mut self.session {
                    s.set_can_write(self.can_write);
                    s.set_writable(self.writable.clone());
                }
                Ok(Received::Access { role, docs })
            }
            (Some(s), Message::Awareness { payload }) => match s.open_awareness(&payload) {
                Ok(payload) => Ok(Received::Awareness { payload }),
                // 解不開（例如對方還在用舊的金鑰）：當作沒收到
                Err(_) => Ok(Received::Sync(Outcome::default())),
            },
            (Some(s), m @ (Message::Entries { .. } | Message::PullDone | Message::Ack { .. })) => Ok(Received::Sync(s.receive(ws, m)?)),
            (None, Message::Entries { .. } | Message::PullDone | Message::Ack { .. }) => Err(Error::Invalid("還沒有開始 E2EE 的同步".into())),
            (_, m) => ws.sync_receive_message(m),
        }
    }

    /// 開始 E2EE 的同步。`account` 是帳號私鑰（64 bytes），`state` 是上次 [`SyncEngine::take_state`] 存的，
    /// `keys` 是 Relay 的 `/api/rooms/{room}/e2ee` 回應。回傳目前的世代；還沒拿到那一代的金鑰時回傳 [`NO_KEY`] 錯誤。
    pub fn start_e2ee(&mut self, room: &str, me: &str, account: &[u8], state: &[u8], keys: &str) -> Result<u32> {
        let account = AccountKeys::from_bytes(account)?;
        let public = account.public();
        let keys: RoomKeysJson = serde_json::from_str(keys).map_err(|e| Error::Invalid(format!("金鑰資訊格式錯誤：{e}")))?;
        let mut s = Session::new(room, me, account, state);
        let mine = b64(&public.to_bytes());
        let guest_items = add_keys(&mut s, &mine, &keys)?;
        // 成員要有目前這一代的工作區金鑰；訪客至少要有一份文件的金鑰
        if s.workspace_key(keys.generation).is_none() && guest_items == 0 {
            return Err(Error::Invalid(NO_KEY.into()));
        }
        s.set_can_write(self.can_write);
        s.set_writable(self.writable.clone());
        let generation = s.generation();
        self.session = Some(s);
        Ok(generation)
    }

    /// 重新拿到金鑰資訊（定期檢查時）：加入新的工作區金鑰、訪客的文件金鑰、成員的公鑰。回傳新的訪客 item 數
    /// （訪客拿到新的文件金鑰時要重新連線，讓 Relay 再送一次剛才解不開的內容）。
    pub fn refresh_keys(&mut self, keys: &str) -> Result<u32> {
        let keys: RoomKeysJson = serde_json::from_str(keys).map_err(|e| Error::Invalid(format!("金鑰資訊格式錯誤：{e}")))?;
        let s = self.session.as_mut().ok_or_else(|| Error::Invalid("還沒有開始 E2EE 的同步".into()))?;
        let mine = b64(&s.public().to_bytes());
        add_keys(s, &mine, &keys)
    }

    pub fn stop_e2ee(&mut self) {
        self.session = None;
    }

    pub fn is_e2ee(&self) -> bool {
        self.session.is_some()
    }

    pub fn session(&self) -> Option<&Session> {
        self.session.as_ref()
    }

    /// 明文：所有文件的 state vector。
    pub fn manifest(&mut self, ws: &mut Workspace) -> Result<Vec<u8>> {
        Ok(ws.sync_manifest()?.encode())
    }

    /// E2EE：每份文件收到哪裡。
    pub fn pull(&mut self, ws: &mut Workspace) -> Result<Vec<u8>> {
        let s = self.session.as_mut().ok_or_else(|| Error::Invalid("還沒有開始 E2EE 的同步".into()))?;
        Ok(s.pull(ws)?.encode())
    }

    /// 本地的修改要送出的訊息（E2EE 還沒 Pull 完、或只能檢視時是 None，但會記住這份文件有沒送出的修改）。
    pub fn encode_update(&mut self, doc: &str, update: &[u8]) -> Result<Option<Vec<u8>>> {
        match &mut self.session {
            Some(s) => Ok(s.local(doc, update)?.map(|m| m.encode())),
            None => Ok(Some(Message::Update { doc: doc.to_owned(), update: update.to_vec() }.encode())),
        }
    }

    pub fn encode_awareness(&mut self, payload: &[u8]) -> Result<Vec<u8>> {
        let payload = match &self.session {
            Some(s) => s.seal_awareness(payload)?,
            None => payload.to_vec(),
        };
        Ok(Message::Awareness { payload }.encode())
    }

    /// 斷線（E2EE：之後重新 Pull）。
    pub fn disconnected(&mut self) {
        if let Some(s) = &mut self.session {
            s.disconnected();
        }
    }

    /// E2EE 的同步狀態有變的話回傳要存的內容（存起來，下次 start_e2ee 時傳回來）。
    pub fn take_state(&mut self) -> Option<Vec<u8>> {
        let s = self.session.as_mut()?;
        s.changed().then(|| s.export_state())
    }

    /// 某一代的工作區金鑰（補包、換金鑰用）。
    pub fn workspace_key(&self, generation: u32) -> Option<Key> {
        self.session.as_ref()?.workspace_key(generation)
    }

    pub fn generations(&self) -> Vec<u32> {
        self.session.as_ref().map(Session::generations).unwrap_or_default()
    }

    /// E2EE 工作區的 blob 在 Relay 上的 ID（命名金鑰固定用第 1 代；訪客用包給他的）。
    pub fn blob_relay_id(&self, plain_id: &str) -> Result<String> {
        let s = self.session.as_ref().ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        if let Some(k) = s.workspace_key(1) {
            return Ok(e2ee::blob_relay_id(&k, plain_id));
        }
        s.guest_blob(plain_id).map(|(rid, _)| rid.clone()).ok_or_else(|| Error::Invalid(format!("{NO_KEY}：沒有這張圖的金鑰")))
    }

    /// 用目前這一代的金鑰加密 blob（訪客不能上傳新的圖片：沒有工作區的命名金鑰）。
    pub fn seal_blob(&self, plain_id: &str, data: &[u8]) -> Result<Vec<u8>> {
        let s = self.session.as_ref().ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        let g = s.generation();
        let k = s.workspace_key(g).ok_or_else(|| Error::Invalid("訪客不能在端對端加密的工作區上傳圖片".into()))?;
        Ok(e2ee::seal_blob(&k, g, plain_id, data))
    }

    /// 解開 blob（加密時綁定了 `plain_id`，搬到別的 ID 會解不開；內容雜湊由存進本地時驗證）。
    pub fn open_blob(&self, plain_id: &str, sealed: &[u8]) -> Result<Vec<u8>> {
        let s = self.session.as_ref().ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        if s.is_member() {
            return e2ee::open_blob(|g| s.workspace_key(g), plain_id, sealed);
        }
        let keys = s.guest_blob(plain_id).map(|(_, k)| k.clone()).unwrap_or_default();
        e2ee::open_blob_keyed(|g| keys.get(&g).copied(), plain_id, sealed)
    }

    /// 收件匣的公鑰（成員；目前這一代），回傳（世代, base64）。
    pub fn inbox_public(&self) -> Result<(u32, String)> {
        let s = self.session.as_ref().filter(|s| s.is_member()).ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        let g = s.generation();
        let wk = s.workspace_key(g).ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        Ok((g, b64(&e2ee::inbox_keys(&wk, g).public().to_bytes())))
    }

    /// 成員：打開收件匣的一筆（`generation` 是訪客包的時候的收件匣世代），回傳 InboxRecord 的 JSON。
    pub fn open_inbox(&self, generation: u32, record: &str) -> Result<String> {
        let s = self.session.as_ref().filter(|s| s.is_member()).ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        let wk = s.workspace_key(generation).ok_or_else(|| Error::Invalid(format!("沒有第 {generation} 代的工作區金鑰")))?;
        let r = e2ee::open_inbox(&e2ee::inbox_keys(&wk, generation), &unb64(record)?)?;
        Ok(serde_json::to_string(&r).expect("JSON"))
    }

    /// 權限索引（成員）：檔案樹的節點和資料庫的列，節點附上加密的標題和排序。回傳 `{hash, entries}`。
    pub fn index(&self, ws: &mut Workspace) -> Result<String> {
        use crate::schema::{read_nodes, row_ids, NodeKind, WORKSPACE_DOC};
        let s = self.session.as_ref().filter(|s| s.is_member()).ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        let mut out = vec![];
        let nodes = read_nodes(ws.doc(WORKSPACE_DOC)?);
        let existing: std::collections::HashSet<String> = ws.list_docs()?.into_iter().collect();
        for n in &nodes {
            let kind = match n.kind {
                NodeKind::Folder => "folder",
                NodeKind::Note => "note",
                NodeKind::Database => "database",
            };
            let meta = serde_json::json!({ "title": n.title, "order": n.order }).to_string();
            out.push(IndexEntry { id: n.id.clone(), parent: n.parent.clone(), kind: kind.into(), meta: Some(b64(&s.seal_meta(&n.id, meta.as_bytes())?)) });
            if n.kind == NodeKind::Database && existing.contains(&n.id) {
                for row in row_ids(ws.doc(&n.id)?) {
                    out.push(IndexEntry { id: row, parent: n.id.clone(), kind: "row".into(), meta: None });
                }
            }
        }
        out.sort_by(|a, b| a.id.cmp(&b.id));
        // 標題每次加密都不一樣（隨機 nonce），呼叫端用明文算的 hash 判斷有沒有變（hash 不會送出去）
        let mut plain: Vec<(&str, &str, &str, &str)> = nodes.iter().map(|n| (n.id.as_str(), n.parent.as_str(), n.title.as_str(), n.order.as_str())).collect();
        plain.sort();
        let rows: Vec<(&str, &str)> = out.iter().filter(|e| e.kind == "row").map(|e| (e.id.as_str(), e.parent.as_str())).collect();
        let hash = crate::blob::blob_id(serde_json::to_string(&(plain, rows)).expect("JSON").as_bytes());
        Ok(serde_json::json!({ "hash": hash, "entries": out }).to_string())
    }

    /// 解開索引裡的標題和排序（訪客的側欄；成員也能用），回傳 `{title, order}` 的 JSON。
    pub fn open_meta(&self, doc: &str, meta: &str) -> Result<String> {
        let s = self.session.as_ref().ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        String::from_utf8(s.open_meta(doc, &unb64(meta)?)?).map_err(|_| Error::Invalid("標題格式錯誤".into()))
    }

    /// 成員：依本地的檔案樹算出每位訪客該拿到、但還沒拿到的金鑰，包好回傳（`guests` 是 Relay 的訪客清單）。
    pub fn guest_wraps(&self, ws: &mut Workspace, guests: &str) -> Result<String> {
        use crate::schema::{read_nodes, row_ids, NodeKind, WORKSPACE_DOC};
        let s = self.session.as_ref().filter(|s| s.is_member()).ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        let guests: Vec<GuestJson> = serde_json::from_str(guests).map_err(|e| Error::Invalid(format!("訪客清單格式錯誤：{e}")))?;
        let g = s.generation();
        let gens = s.generations();
        let nodes = read_nodes(ws.doc(WORKSPACE_DOC)?);
        let existing: std::collections::HashSet<String> = ws.list_docs()?.into_iter().collect();
        let mut kids: HashMap<&str, Vec<&crate::schema::NodeInfo>> = HashMap::new();
        for n in &nodes {
            kids.entry(n.parent.as_str()).or_default().push(n);
        }
        let first = s.workspace_key(1);
        let mut out = vec![];
        for guest in guests {
            let Some(public) = guest.public else { continue };
            let Ok(pk) = PublicKeys::from_bytes(&unb64(&public)?) else { continue };
            // 分享的節點和底下的所有節點、資料庫的列
            let mut docs = std::collections::BTreeSet::new();
            let mut stack: Vec<&crate::schema::NodeInfo> = nodes.iter().filter(|n| guest.grants.contains(&n.id)).collect();
            while let Some(n) = stack.pop() {
                if !docs.insert(n.id.clone()) {
                    continue;
                }
                if n.kind == NodeKind::Database && existing.contains(&n.id) {
                    docs.extend(row_ids(ws.doc(&n.id)?));
                }
                stack.extend(kids.get(n.id.as_str()).into_iter().flatten().copied());
            }
            let mut blobs = std::collections::HashSet::new();
            for d in &docs {
                if existing.contains(d) {
                    crate::gc::doc_blob_ids(ws.doc(d)?, &mut blobs);
                }
            }
            let has: std::collections::HashSet<&str> = guest.has.iter().map(String::as_str).collect();
            let mut items = vec![];
            for d in &docs {
                let item = e2ee::item_name(g, &format!("doc:{d}"));
                if has.contains(item.as_str()) {
                    continue;
                }
                let keys = gens.iter().filter_map(|gg| s.workspace_key(*gg).map(|wk| (*gg, crypto::doc_key(&wk, *gg, d)))).collect();
                let bundle = e2ee::GuestBundle { keys, relay: None };
                items.push(ItemWrap { item, wrapped: b64(&crypto::seal(&pk, &serde_json::to_vec(&bundle).expect("JSON"))) });
            }
            let mut blobs: Vec<String> = blobs.into_iter().collect();
            blobs.sort();
            for b in blobs {
                let item = e2ee::item_name(g, &format!("blob:{b}"));
                let Some(first) = first else { break };
                if has.contains(item.as_str()) {
                    continue;
                }
                let keys = gens.iter().filter_map(|gg| s.workspace_key(*gg).map(|wk| (*gg, e2ee::blob_key(&wk, *gg, &b)))).collect();
                let bundle = e2ee::GuestBundle { keys, relay: Some(e2ee::blob_relay_id(&first, &b)) };
                items.push(ItemWrap { item, wrapped: b64(&crypto::seal(&pk, &serde_json::to_vec(&bundle).expect("JSON"))) });
            }
            if !items.is_empty() {
                out.push(GuestWrap { user_id: guest.user_id, public, items });
            }
        }
        Ok(serde_json::to_string(&out).expect("JSON 編碼不會失敗"))
    }
}

/// 把金鑰資訊裡包給自己（`mine` 是自己公鑰的 base64）的東西加進 session，回傳新的訪客 item 數。
fn add_keys(s: &mut Session, mine: &str, keys: &RoomKeysJson) -> Result<u32> {
    for w in keys.mine.iter().filter(|w| w.public == mine) {
        // 有一把壞掉的不要擋住其他的
        let _ = s.open_workspace_key(w.generation, &unb64(&w.wrapped)?);
    }
    for sg in &keys.signers {
        if let Ok(k) = PublicKeys::from_bytes(&unb64(&sg.public)?) {
            s.add_signer(&sg.user_id, k);
        }
    }
    let mut new = 0;
    for it in keys.guest.iter().filter(|w| w.public == mine) {
        if s.open_guest_item(&it.item, &unb64(&it.wrapped)?).unwrap_or(false) {
            new += 1;
        }
    }
    s.set_generation(keys.generation);
    Ok(new)
}

// ───────────────────────────── 金鑰管理 ─────────────────────────────

/// 新的帳號金鑰：私鑰、公鑰（base64）、恢復碼、用恢復碼加密的備份（base64，上傳到 Relay）。
#[derive(Debug, Serialize)]
pub struct NewAccount {
    pub secret: String,
    pub public: String,
    #[serde(rename = "recoveryCode")]
    pub recovery_code: String,
    pub backup: String,
    pub fingerprint: String,
}

pub fn new_account() -> NewAccount {
    let keys = AccountKeys::generate();
    let code = crypto::generate_recovery_code();
    let backup = crypto::backup_account(&keys, &crypto::recovery_key(&code).expect("剛產生的恢復碼一定合法"));
    let public = keys.public();
    NewAccount { secret: b64(&keys.to_bytes()), public: b64(&public.to_bytes()), recovery_code: code, backup: b64(&backup), fingerprint: public.fingerprint() }
}

/// 用恢復碼解開 Relay 上的備份，回傳（私鑰, 公鑰）的 base64。
pub fn restore_account(backup: &str, code: &str) -> Result<(String, String)> {
    let keys = crypto::restore_account(&unb64(backup)?, &crypto::recovery_key(code)?)?;
    Ok((b64(&keys.to_bytes()), b64(&keys.public().to_bytes())))
}

/// 公鑰的指紋（給人比對）。
pub fn fingerprint(public: &str) -> Result<String> {
    Ok(PublicKeys::from_bytes(&unb64(public)?)?.fingerprint())
}

/// 私鑰對應的公鑰（base64）。
pub fn public_of(secret: &str) -> Result<String> {
    Ok(b64(&AccountKeys::from_bytes(&unb64(secret)?)?.public().to_bytes()))
}

/// 新的工作區金鑰（base64）。
pub fn new_workspace_key() -> String {
    b64(&crypto::generate_key())
}

/// 把一把金鑰（base64）包給某把公鑰（base64），回傳 base64。
pub fn wrap_key(public: &str, key: &str) -> Result<String> {
    Ok(b64(&crypto::seal(&PublicKeys::from_bytes(&unb64(public)?)?, &unb64(key)?)))
}

fn key32(b64key: &str) -> Result<Key> {
    unb64(b64key)?.as_slice().try_into().map_err(|_| Error::Invalid("金鑰長度不對".into()))
}

/// 從明文轉換時用：用第 1 代的工作區金鑰把一份文件的完整狀態加密成快照，回傳 `Message::Snapshot` 的編碼（直接 PUT 給 Relay）。
pub fn seal_snapshot(room: &str, me: &str, account: &str, workspace_key: &str, doc: &str, state: &[u8]) -> Result<Vec<u8>> {
    let mut s = Session::new(room, me, AccountKeys::from_bytes(&unb64(account)?)?, b"");
    s.add_workspace_key(1, key32(workspace_key)?);
    Ok(Message::Snapshot { doc: doc.to_owned(), upto: 1, sealed: s.seal_snapshot(doc, state)? }.encode())
}

/// 新裝置要求舊裝置核准：臨時的金鑰對，回傳（私鑰, 公鑰, 驗證碼），都是 base64（驗證碼是 6 位數字）。
pub fn new_device_request() -> (String, String, String) {
    let keys = AccountKeys::generate();
    let public = keys.public();
    (b64(&keys.to_bytes()), b64(&public.to_bytes()), device_code_of(&public))
}

fn device_code_of(public: &PublicKeys) -> String {
    use sha2::Digest;
    let h = sha2::Sha256::digest(public.to_bytes());
    let n = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) % 1_000_000;
    format!("{n:06}")
}

/// 舊裝置顯示的驗證碼（跟新裝置上的比對，Relay 換掉公鑰的話會不一樣）。
pub fn device_code(public: &str) -> Result<String> {
    Ok(device_code_of(&PublicKeys::from_bytes(&unb64(public)?)?))
}

/// 新裝置：打開舊裝置包給臨時公鑰的帳號私鑰。
pub fn open_device_approval(request_secret: &str, sealed: &str) -> Result<String> {
    let keys = AccountKeys::from_bytes(&unb64(request_secret)?)?;
    Ok(b64(&keys.open(&unb64(sealed)?)?))
}

/// 新的分享連結金鑰：回傳（放進網址 `#k=` 的 base64url, 連結的公鑰 base64）。
pub fn new_link_key() -> (String, String) {
    use base64::Engine;
    let secret = crypto::generate_key();
    (base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(secret), b64(&e2ee::link_keys(&secret).public().to_bytes()))
}

fn link_secret(fragment: &str) -> Result<Key> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(fragment.trim())
        .ok()
        .and_then(|k| k.as_slice().try_into().ok())
        .ok_or_else(|| Error::Invalid("連結裡的金鑰格式不對".into()))
}

/// 拿到連結的人：把包給連結的金鑰（`[{item, wrapped}]` 的 JSON）改包給自己的公鑰（base64），回傳同樣格式的 JSON。
pub fn rewrap_link_items(fragment: &str, items: &str, target: &str) -> Result<String> {
    #[derive(Deserialize, Serialize)]
    struct It {
        item: String,
        wrapped: String,
    }
    let secret = link_secret(fragment)?;
    let target = PublicKeys::from_bytes(&unb64(target)?)?;
    let items: Vec<It> = serde_json::from_str(items).map_err(|e| Error::Invalid(format!("金鑰包格式錯誤：{e}")))?;
    let out: Vec<It> = items
        .into_iter()
        .map(|it| Ok(It { wrapped: b64(&e2ee::rewrap_link_item(&secret, &unb64(&it.wrapped)?, &target)?), item: it.item }))
        .collect::<Result<_>>()?;
    Ok(serde_json::to_string(&out).expect("JSON"))
}

/// 訪客上傳圖片：`inbox` 是收件匣的公鑰（base64）。
pub fn seal_guest_upload(inbox: &str, plain_id: &str, data: &[u8]) -> Result<GuestUpload> {
    let pk = PublicKeys::from_bytes(&unb64(inbox)?)?;
    let (relay, sealed, record) = e2ee::seal_guest_upload(&pk, plain_id, data);
    Ok(GuestUpload { relay, sealed, record: b64(&record) })
}

/// 成員：用收件匣紀錄（InboxRecord 的 JSON）解開訪客上傳的圖片。
pub fn open_guest_upload(record: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    let r: e2ee::InboxRecord = serde_json::from_str(record).map_err(|e| Error::Invalid(format!("收件匣的紀錄格式錯誤：{e}")))?;
    e2ee::open_guest_upload(&r, sealed)
}

/// 從明文轉換時用：blob 的 Relay ID 和第 1 代的密文。
pub fn seal_blob_with(workspace_key: &str, plain_id: &str, data: &[u8]) -> Result<(String, Vec<u8>)> {
    let k = key32(workspace_key)?;
    Ok((e2ee::blob_relay_id(&k, plain_id), e2ee::seal_blob(&k, 1, plain_id, data)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::MemoryStore;

    #[test]
    fn account_restore_and_engine_start() {
        let acc = new_account();
        let (secret, public) = restore_account(&acc.backup, &acc.recovery_code).unwrap();
        assert_eq!(public, acc.public);
        assert_eq!(public_of(&secret).unwrap(), acc.public);
        assert_eq!(fingerprint(&public).unwrap(), acc.fingerprint);
        assert!(restore_account(&acc.backup, &crypto::generate_recovery_code()).is_err());

        let wk = new_workspace_key();
        let wrapped = wrap_key(&acc.public, &wk).unwrap();
        let other = new_account();
        let keys = serde_json::json!({
            "generation": 1,
            "mine": [{ "generation": 1, "public": acc.public, "wrapped": wrapped }, { "generation": 1, "public": other.public, "wrapped": "AAAA" }],
            "signers": [{ "userId": "me", "public": acc.public }],
        })
        .to_string();
        let mut e = SyncEngine::new();
        e.start_e2ee("r", "me", &unb64(&secret).unwrap(), b"", &keys).unwrap();
        assert_eq!(b64(&e.workspace_key(1).unwrap()), wk);
        // 還沒有第 2 代的金鑰
        let later = keys.replace("\"generation\":1,\"mine\"", "\"generation\":2,\"mine\"");
        let err = SyncEngine::new().start_e2ee("r", "me", &unb64(&secret).unwrap(), b"", &later);
        assert!(err.is_err_and(|e| e.to_string().contains(NO_KEY)));

        // blob
        let id = crate::blob::blob_id(b"img");
        let sealed = e.seal_blob(&id, b"img").unwrap();
        assert_eq!(e.open_blob(&id, &sealed).unwrap(), b"img");
        assert!(e.open_blob(&crate::blob::blob_id(b"x"), &sealed).is_err());
        let (rid, conv) = seal_blob_with(&wk, &id, b"img").unwrap();
        assert_eq!(rid, e.blob_relay_id(&id).unwrap());
        assert_eq!(e.open_blob(&id, &conv).unwrap(), b"img");

        // 分享連結：包給連結的金鑰，拿到連結的人改包給自己
        let (frag, link_pub) = new_link_key();
        let g = new_account();
        let w = wrap_key(&link_pub, &wk).unwrap();
        let items = serde_json::json!([{ "item": "g1:doc:n1", "wrapped": w }]).to_string();
        let mine: serde_json::Value = serde_json::from_str(&rewrap_link_items(&frag, &items, &g.public).unwrap()).unwrap();
        let (gs, _) = restore_account(&g.backup, &g.recovery_code).unwrap();
        let opened = AccountKeys::from_bytes(&unb64(&gs).unwrap()).unwrap().open(&unb64(mine[0]["wrapped"].as_str().unwrap()).unwrap()).unwrap();
        assert_eq!(b64(&opened), wk);
        assert!(rewrap_link_items(&new_link_key().0, &items, &g.public).is_err(), "別的連結金鑰打不開");

        // 舊裝置核准新裝置：把帳號私鑰包給臨時公鑰，驗證碼兩邊一樣
        let (req_secret, req_public, code) = new_device_request();
        assert_eq!(code.len(), 6);
        assert_eq!(device_code(&req_public).unwrap(), code);
        assert_ne!(device_code(&new_device_request().1).unwrap(), "", "每次不一樣的金鑰");
        let sealed = wrap_key(&req_public, &secret).unwrap();
        assert_eq!(open_device_approval(&req_secret, &sealed).unwrap(), secret);
        assert!(open_device_approval(&new_device_request().0, &sealed).is_err());

        // 只能檢視：Access 先到、session 後建立也要生效
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        let mut v = SyncEngine::new();
        v.receive(&mut ws, &Message::Access { role: "viewer".into(), docs: vec![] }.encode()).unwrap();
        v.start_e2ee("r", "me", &unb64(&secret).unwrap(), b"", &keys).unwrap();
        v.receive(&mut ws, &Message::PullDone.encode()).unwrap();
        assert_eq!(v.encode_update("n1", &[0, 0]).unwrap(), None);
        // 明文：照舊包成 Update
        let mut p = SyncEngine::new();
        assert!(p.encode_update("n1", &[0, 0]).unwrap().is_some());
        assert!(p.take_state().is_none());
    }
}
