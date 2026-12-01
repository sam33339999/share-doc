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
                if let Some(s) = &mut self.session {
                    s.set_can_write(self.can_write);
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
        for w in keys.mine.iter().filter(|w| w.public == mine) {
            // 有一把壞掉的不要擋住其他的
            let _ = s.open_workspace_key(w.generation, &unb64(&w.wrapped)?);
        }
        for sg in &keys.signers {
            if let Ok(k) = PublicKeys::from_bytes(&unb64(&sg.public)?) {
                s.add_signer(&sg.user_id, k);
            }
        }
        if s.workspace_key(keys.generation).is_none() {
            return Err(Error::Invalid(NO_KEY.into()));
        }
        s.set_can_write(self.can_write);
        let generation = s.generation();
        self.session = Some(s);
        Ok(generation)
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

    /// E2EE 工作區的 blob 在 Relay 上的 ID（命名金鑰固定用第 1 代）。
    pub fn blob_relay_id(&self, plain_id: &str) -> Result<String> {
        let k = self.workspace_key(1).ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        Ok(e2ee::blob_relay_id(&k, plain_id))
    }

    /// 用目前這一代的金鑰加密 blob。
    pub fn seal_blob(&self, plain_id: &str, data: &[u8]) -> Result<Vec<u8>> {
        let s = self.session.as_ref().ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        let g = s.generation();
        let k = s.workspace_key(g).ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        Ok(e2ee::seal_blob(&k, g, plain_id, data))
    }

    /// 解開 blob（加密時綁定了 `plain_id`，搬到別的 ID 會解不開；內容雜湊由存進本地時驗證）。
    pub fn open_blob(&self, plain_id: &str, sealed: &[u8]) -> Result<Vec<u8>> {
        let s = self.session.as_ref().ok_or_else(|| Error::Invalid(NO_KEY.into()))?;
        e2ee::open_blob(|g| s.workspace_key(g), plain_id, sealed)
    }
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
