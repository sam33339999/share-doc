//! 同步協定（伺服器和客戶端共用，不碰 IO）。
//!
//! 以 y-sync 為基礎：用 state vector 算出對方缺少的差異。傳輸（WebSocket、重新連線）由各平台負責，
//! 這裡只負責「訊息的格式」和「收到訊息後要怎麼處理、回什麼」。
//!
//! ## Envelope
//!
//! 每則訊息（WebSocket 的一個 binary frame）：
//!
//! ```text
//! "SD" | version: u8 | flags: u8 | kind: u8 | body…
//! ```
//!
//! - `version`：這則訊息用的協定版本。Hello 的格式永遠不變，雙方先用它協商版本。
//! - `flags`：bit 0 = 內容有加密（之後的 E2EE 用；目前收到就拒絕）。其他位元保留，必須是 0。
//! - body 裡的字串和位元組陣列都是「varint 長度 + 內容」（跟 lib0 / y-protocols 一樣）。
//!
//! ## 流程
//!
//! ```text
//! client → Hello { min, max, room }
//! client → Auth { token }                server → Welcome { version } + Access { role, docs } 或 Error（auth / forbidden）
//! client → Manifest [(docId, sv)…]      server → 每份文件：SyncStep2（client 缺的）+ SyncStep1（server 的 sv）
//!                                                 client 沒有的文件：SyncStep2（完整狀態）
//! client → SyncStep2（server 缺的）
//! 之後雙方：Update { docId, update }（server 轉播給同一個 room 的其他連線）
//! ```
//!
//! 離線期間的修改在下次連線時靠 Manifest 補齊；CRDT 套用重複的 update 沒有副作用。
//!
//! ## 版本
//!
//! - v1：沒有帳號，知道 room 就能讀寫。
//! - v2：Hello 之後要送 Auth（登入 token），伺服器檢查權限後才回 Welcome，接著用 Access 告訴客戶端自己的角色。
//!   v1 的客戶端連 v2 的伺服器會收到 `version` 錯誤。
//! - v3：E2EE 工作區（見 [`crate::e2ee`]）。Welcome 之後伺服器送 Mode；E2EE 工作區改用 Pull / Entries / Push / Ack / Snapshot，
//!   伺服器只存密文。明文工作區的流程和 v2 一樣，所以 v2 的客戶端還能連明文工作區（E2EE 工作區會收到 `version` 錯誤）。
//!   v2 就有的訊息種類，envelope 的版本 byte 一律寫 2（同一份編碼可以轉播給 v2 和 v3 的連線）；v3 新增的種類寫 3。

use yrs::encoding::read::{Cursor, Read};
use yrs::encoding::write::Write;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{ReadTxn, StateVector, Transact};

use crate::e2ee::Sealed;
use crate::{Error, Result, Workspace};

/// 這一版實作的協定版本。改了訊息格式就加一，並保留舊版的解碼。
pub const PROTOCOL_VERSION: u8 = 3;
/// 能接受的最舊版本。
pub const MIN_PROTOCOL_VERSION: u8 = 2;

const MAGIC: &[u8; 2] = b"SD";
pub const FLAG_ENCRYPTED: u8 = 0b0000_0001;

/// 空的 update（沒有新增也沒有刪除），不用送。
const EMPTY_UPDATE: &[u8] = &[0, 0];

#[derive(Debug, Clone, PartialEq)]
pub enum Message {
    /// client 打招呼：支援的版本範圍、要加入的 room（workspace）。
    Hello { min: u8, max: u8, room: String, client: String },
    /// server 回應：選定的版本。
    Welcome { version: u8, room: String },
    /// 每份文件的 state vector（client 連線後送一次）。
    Manifest { docs: Vec<(String, Vec<u8>)> },
    /// 「我有這些」：對方回 SyncStep2，內容是我缺的。
    SyncStep1 { doc: String, sv: Vec<u8> },
    /// 對 SyncStep1 或 Manifest 的回應：對方缺的差異。
    SyncStep2 { doc: String, update: Vec<u8> },
    /// 即時的修改。
    Update { doc: String, update: Vec<u8> },
    /// 游標、在線狀態（y-protocols 的 awareness 格式）。server 不解讀，直接轉播。
    Awareness { payload: Vec<u8> },
    Error { code: String, message: String },
    /// client 證明身分（v2）：登入後拿到的 session token 或個人存取 token。緊接在 Hello 後面送。
    Auth { token: String },
    /// server 告訴 client 它在這個 room 的權限（v2）：`role` 是整個工作區的角色（owner / editor / viewer，
    /// 只有單篇權限的訪客是空字串），`docs` 是單篇層級的權限（文件 ID, 角色）。權限改變時會再送一次。
    Access { role: String, docs: Vec<(String, String)> },
    /// server 告訴 client 這個工作區的模式（v3，緊接在 Welcome 後面）：`generation` 是 0 = 明文；
    /// 其他 = E2EE，數字是目前的金鑰世代。
    Mode { generation: u32 },
    /// E2EE：client 連上後送一次「每份文件我已經有到第幾筆」。
    Pull { docs: Vec<(String, u64)> },
    /// E2EE：server 送某份文件 client 還沒有的部分。`snapshot` 是（取代到第幾筆, 快照）；
    /// `pending` 是 server 上快照之後還有幾筆紀錄（client 用來決定要不要合併）。
    Entries { doc: String, snapshot: Option<(u64, Sealed)>, entries: Vec<(u64, Sealed)>, pending: u32 },
    /// E2EE：Pull 的回應都送完了。
    PullDone,
    /// E2EE：client 送出一筆修改。`id` 是 client 自己編的，Ack 會帶回來。
    Push { doc: String, id: u64, sealed: Sealed },
    /// E2EE：server 收到 Push，編成第 `seq` 筆。
    Ack { id: u64, doc: String, seq: u64, pending: u32 },
    /// E2EE：client 上傳合併好的快照，取代第 `upto` 筆（含）以前的紀錄。
    Snapshot { doc: String, upto: u64, sealed: Sealed },
}

mod kind {
    pub const HELLO: u8 = 0;
    pub const WELCOME: u8 = 1;
    pub const MANIFEST: u8 = 2;
    pub const STEP1: u8 = 3;
    pub const STEP2: u8 = 4;
    pub const UPDATE: u8 = 5;
    pub const AWARENESS: u8 = 6;
    pub const ERROR: u8 = 7;
    pub const AUTH: u8 = 8;
    pub const ACCESS: u8 = 9;
    // v3
    pub const MODE: u8 = 10;
    pub const PULL: u8 = 11;
    pub const ENTRIES: u8 = 12;
    pub const PULL_DONE: u8 = 13;
    pub const PUSH: u8 = 14;
    pub const ACK: u8 = 15;
    pub const SNAPSHOT: u8 = 16;
}

/// envelope 的版本 byte：v2 就有的種類寫 2，v3 新增的寫 3（見模組說明）。
fn kind_version(k: u8) -> u8 {
    if k >= kind::MODE { 3 } else { 2 }
}

fn write_sealed(out: &mut Vec<u8>, s: &Sealed) {
    out.write_var(s.generation);
    out.write_string(&s.author);
    out.write_buf(&s.data);
    out.write_buf(&s.sig);
}

fn read_sealed(c: &mut Cursor) -> std::result::Result<Sealed, yrs::encoding::read::Error> {
    Ok(Sealed { generation: c.read_var()?, author: c.read_string()?.to_owned(), data: c.read_buf()?.to_vec(), sig: c.read_buf()?.to_vec() })
}

impl Message {
    pub fn encode(&self) -> Vec<u8> {
        let mut out: Vec<u8> = Vec::with_capacity(64);
        out.write_all(MAGIC);
        out.write_u8(0); // 版本 byte，種類決定後再填
        out.write_u8(0);
        match self {
            Message::Hello { min, max, room, client } => {
                out.write_u8(kind::HELLO);
                out.write_u8(*min);
                out.write_u8(*max);
                out.write_string(room);
                out.write_string(client);
            }
            Message::Welcome { version, room } => {
                out.write_u8(kind::WELCOME);
                out.write_u8(*version);
                out.write_string(room);
            }
            Message::Manifest { docs } => {
                out.write_u8(kind::MANIFEST);
                out.write_var(docs.len() as u64);
                for (id, sv) in docs {
                    out.write_string(id);
                    out.write_buf(sv);
                }
            }
            Message::SyncStep1 { doc, sv } => {
                out.write_u8(kind::STEP1);
                out.write_string(doc);
                out.write_buf(sv);
            }
            Message::SyncStep2 { doc, update } => {
                out.write_u8(kind::STEP2);
                out.write_string(doc);
                out.write_buf(update);
            }
            Message::Update { doc, update } => {
                out.write_u8(kind::UPDATE);
                out.write_string(doc);
                out.write_buf(update);
            }
            Message::Awareness { payload } => {
                out.write_u8(kind::AWARENESS);
                out.write_buf(payload);
            }
            Message::Error { code, message } => {
                out.write_u8(kind::ERROR);
                out.write_string(code);
                out.write_string(message);
            }
            Message::Auth { token } => {
                out.write_u8(kind::AUTH);
                out.write_string(token);
            }
            Message::Access { role, docs } => {
                out.write_u8(kind::ACCESS);
                out.write_string(role);
                out.write_var(docs.len() as u64);
                for (id, role) in docs {
                    out.write_string(id);
                    out.write_string(role);
                }
            }
            Message::Mode { generation } => {
                out.write_u8(kind::MODE);
                out.write_var(*generation);
            }
            Message::Pull { docs } => {
                out.write_u8(kind::PULL);
                out.write_var(docs.len() as u64);
                for (id, seq) in docs {
                    out.write_string(id);
                    out.write_var(*seq);
                }
            }
            Message::Entries { doc, snapshot, entries, pending } => {
                out.write_u8(kind::ENTRIES);
                out.write_string(doc);
                match snapshot {
                    Some((upto, s)) => {
                        out.write_u8(1);
                        out.write_var(*upto);
                        write_sealed(&mut out, s);
                    }
                    None => out.write_u8(0),
                }
                out.write_var(entries.len() as u64);
                for (seq, s) in entries {
                    out.write_var(*seq);
                    write_sealed(&mut out, s);
                }
                out.write_var(*pending);
            }
            Message::PullDone => out.write_u8(kind::PULL_DONE),
            Message::Push { doc, id, sealed } => {
                out.write_u8(kind::PUSH);
                out.write_string(doc);
                out.write_var(*id);
                write_sealed(&mut out, sealed);
            }
            Message::Ack { id, doc, seq, pending } => {
                out.write_u8(kind::ACK);
                out.write_var(*id);
                out.write_string(doc);
                out.write_var(*seq);
                out.write_var(*pending);
            }
            Message::Snapshot { doc, upto, sealed } => {
                out.write_u8(kind::SNAPSHOT);
                out.write_string(doc);
                out.write_var(*upto);
                write_sealed(&mut out, sealed);
            }
        }
        out[2] = kind_version(out[4]);
        out
    }

    pub fn decode(data: &[u8]) -> Result<Message> {
        let bad = |what: &str| Error::Invalid(format!("同步訊息格式錯誤：{what}"));
        if data.len() < 5 || &data[..2] != MAGIC {
            return Err(bad("不是 share-doc 的訊息"));
        }
        let version = data[2];
        let flags = data[3];
        let k = data[4];
        // Hello 的格式永遠不變，任何版本都要能讀；其他訊息必須是支援的版本
        if k != kind::HELLO && (!(MIN_PROTOCOL_VERSION..=PROTOCOL_VERSION).contains(&version) || version < kind_version(k)) {
            return Err(Error::Invalid(format!("不支援的協定版本 {version}")));
        }
        if flags & FLAG_ENCRYPTED != 0 {
            return Err(Error::Invalid("還不支援加密的訊息".into()));
        }
        if flags & !FLAG_ENCRYPTED != 0 {
            return Err(bad("未知的 flags"));
        }
        let mut c = Cursor::new(&data[5..]);
        let e = |_| bad("內容不完整");
        let s = |c: &mut Cursor| -> Result<String> { Ok(c.read_string().map_err(e)?.to_owned()) };
        let b = |c: &mut Cursor| -> Result<Vec<u8>> { Ok(c.read_buf().map_err(e)?.to_vec()) };
        let msg = match k {
            kind::HELLO => Message::Hello { min: c.read_u8().map_err(e)?, max: c.read_u8().map_err(e)?, room: s(&mut c)?, client: s(&mut c)? },
            kind::WELCOME => Message::Welcome { version: c.read_u8().map_err(e)?, room: s(&mut c)? },
            kind::MANIFEST => {
                let n: u64 = c.read_var().map_err(e)?;
                if n > 1_000_000 {
                    return Err(bad("文件數量不合理"));
                }
                let mut docs = Vec::with_capacity(n.min(1024) as usize);
                for _ in 0..n {
                    docs.push((s(&mut c)?, b(&mut c)?));
                }
                Message::Manifest { docs }
            }
            kind::STEP1 => Message::SyncStep1 { doc: s(&mut c)?, sv: b(&mut c)? },
            kind::STEP2 => Message::SyncStep2 { doc: s(&mut c)?, update: b(&mut c)? },
            kind::UPDATE => Message::Update { doc: s(&mut c)?, update: b(&mut c)? },
            kind::AWARENESS => Message::Awareness { payload: b(&mut c)? },
            kind::ERROR => Message::Error { code: s(&mut c)?, message: s(&mut c)? },
            kind::AUTH => Message::Auth { token: s(&mut c)? },
            kind::ACCESS => {
                let role = s(&mut c)?;
                let n: u64 = c.read_var().map_err(e)?;
                if n > 1_000_000 {
                    return Err(bad("文件數量不合理"));
                }
                let mut docs = Vec::with_capacity(n.min(1024) as usize);
                for _ in 0..n {
                    docs.push((s(&mut c)?, s(&mut c)?));
                }
                Message::Access { role, docs }
            }
            kind::MODE => Message::Mode { generation: c.read_var().map_err(e)? },
            kind::PULL => {
                let n: u64 = c.read_var().map_err(e)?;
                if n > 1_000_000 {
                    return Err(bad("文件數量不合理"));
                }
                let mut docs = Vec::with_capacity(n.min(1024) as usize);
                for _ in 0..n {
                    docs.push((s(&mut c)?, c.read_var().map_err(e)?));
                }
                Message::Pull { docs }
            }
            kind::ENTRIES => {
                let doc = s(&mut c)?;
                let snapshot = match c.read_u8().map_err(e)? {
                    0 => None,
                    1 => Some((c.read_var().map_err(e)?, read_sealed(&mut c).map_err(e)?)),
                    _ => return Err(bad("快照旗標")),
                };
                let n: u64 = c.read_var().map_err(e)?;
                if n > 10_000_000 {
                    return Err(bad("紀錄數量不合理"));
                }
                let mut entries = Vec::with_capacity(n.min(1024) as usize);
                for _ in 0..n {
                    entries.push((c.read_var().map_err(e)?, read_sealed(&mut c).map_err(e)?));
                }
                Message::Entries { doc, snapshot, entries, pending: c.read_var().map_err(e)? }
            }
            kind::PULL_DONE => Message::PullDone,
            kind::PUSH => Message::Push { doc: s(&mut c)?, id: c.read_var().map_err(e)?, sealed: read_sealed(&mut c).map_err(e)? },
            kind::ACK => Message::Ack { id: c.read_var().map_err(e)?, doc: s(&mut c)?, seq: c.read_var().map_err(e)?, pending: c.read_var().map_err(e)? },
            kind::SNAPSHOT => Message::Snapshot { doc: s(&mut c)?, upto: c.read_var().map_err(e)?, sealed: read_sealed(&mut c).map_err(e)? },
            other => return Err(bad(&format!("未知的訊息種類 {other}"))),
        };
        Ok(msg)
    }
}

/// 從雙方支援的版本範圍選出共同的最高版本。
pub fn negotiate(min: u8, max: u8) -> Option<u8> {
    let hi = max.min(PROTOCOL_VERSION);
    let lo = min.max(MIN_PROTOCOL_VERSION);
    (lo <= hi).then_some(hi)
}

/// client 一開始送的 Hello。
pub fn hello(room: &str, client: &str) -> Message {
    Message::Hello { min: MIN_PROTOCOL_VERSION, max: PROTOCOL_VERSION, room: room.to_owned(), client: client.to_owned() }
}

/// client 緊接在 Hello 後面送的 Auth。
pub fn auth(token: &str) -> Message {
    Message::Auth { token: token.to_owned() }
}

/// 處理一則訊息的結果。
#[derive(Debug, Default)]
pub struct Outcome {
    /// 要回給對方的訊息。
    pub replies: Vec<Message>,
    /// 實際套用到本地的 update（客戶端要轉給 UI；伺服器要轉播給其他連線）。
    pub applied: Vec<(String, Vec<u8>)>,
}

/// 客戶端收到一則訊息後要做的事（給各平台的 binding 用）。
#[derive(Debug)]
pub enum Received {
    Welcome { version: u8 },
    Error { code: String, message: String },
    Awareness { payload: Vec<u8> },
    /// 權限（連上時一次，之後權限改變時再送）。
    Access { role: String, docs: Vec<(String, String)> },
    /// 工作區的模式（v3）：0 = 明文，其他 = E2EE 的金鑰世代。
    Mode { generation: u32 },
    /// 同步訊息：回覆要送出、套用的 update 要轉給 UI。
    Sync(Outcome),
}

impl Workspace {
    /// 解碼並處理一則來自伺服器的訊息。
    pub fn sync_receive(&mut self, data: &[u8]) -> Result<Received> {
        self.sync_receive_message(Message::decode(data)?)
    }

    /// 同 [`Workspace::sync_receive`]，訊息已經解碼好。
    pub fn sync_receive_message(&mut self, msg: Message) -> Result<Received> {
        Ok(match msg {
            Message::Welcome { version, .. } => Received::Welcome { version },
            Message::Error { code, message } => Received::Error { code, message },
            Message::Awareness { payload } => Received::Awareness { payload },
            Message::Access { role, docs } => Received::Access { role, docs },
            Message::Mode { generation } => Received::Mode { generation },
            other => Received::Sync(self.sync_handle(other)?),
        })
    }

    pub(crate) fn state_vector(&mut self, id: &str) -> Result<Vec<u8>> {
        Ok(self.doc(id)?.transact().state_vector().encode_v1())
    }

    /// 對方（state vector = sv）缺少的差異。
    pub(crate) fn diff_for(&mut self, id: &str, sv: &[u8]) -> Result<Vec<u8>> {
        let sv = if sv.is_empty() { StateVector::default() } else { StateVector::decode_v1(sv).map_err(|e| Error::Invalid(format!("state vector：{e}")))? };
        Ok(self.doc(id)?.transact().encode_state_as_update_v1(&sv))
    }

    /// 「我有這些」：請對方把我缺的送來（伺服器在權限變成可以寫時用，讓客戶端補送之前被拒絕的修改）。
    pub fn sync_step1(&mut self, id: &str) -> Result<Message> {
        Ok(Message::SyncStep1 { doc: id.to_owned(), sv: self.state_vector(id)? })
    }

    /// 所有文件的 state vector（連線時送給 server）。
    pub fn sync_manifest(&mut self) -> Result<Message> {
        let mut docs = Vec::new();
        for id in self.list_docs()? {
            let sv = self.state_vector(&id)?;
            docs.push((id, sv));
        }
        Ok(Message::Manifest { docs })
    }

    /// 處理同步訊息（Hello / Welcome 由呼叫端處理）。
    pub fn sync_handle(&mut self, msg: Message) -> Result<Outcome> {
        let mut out = Outcome::default();
        match msg {
            Message::Manifest { docs } => {
                let mut mentioned = std::collections::HashSet::new();
                for (id, sv) in docs {
                    let diff = self.diff_for(&id, &sv)?;
                    if diff != EMPTY_UPDATE {
                        out.replies.push(Message::SyncStep2 { doc: id.clone(), update: diff });
                    }
                    out.replies.push(Message::SyncStep1 { doc: id.clone(), sv: self.state_vector(&id)? });
                    mentioned.insert(id);
                }
                // 對方完全沒有的文件：送完整狀態
                for id in self.list_docs()? {
                    if !mentioned.contains(&id) {
                        let full = self.diff_for(&id, &[])?;
                        if full != EMPTY_UPDATE {
                            out.replies.push(Message::SyncStep2 { doc: id, update: full });
                        }
                    }
                }
            }
            Message::SyncStep1 { doc, sv } => {
                let diff = self.diff_for(&doc, &sv)?;
                if diff != EMPTY_UPDATE {
                    out.replies.push(Message::SyncStep2 { doc, update: diff });
                }
            }
            Message::SyncStep2 { doc, update } | Message::Update { doc, update } => {
                if update != EMPTY_UPDATE {
                    self.apply_update(&doc, &update)?;
                    out.applied.push((doc, update));
                }
            }
            Message::Awareness { .. } | Message::Hello { .. } | Message::Welcome { .. } | Message::Error { .. } | Message::Auth { .. } | Message::Access { .. } => {}
            // E2EE 的訊息由 crate::e2ee 處理；明文的正本收到就忽略
            Message::Mode { .. } | Message::Pull { .. } | Message::Entries { .. } | Message::PullDone | Message::Push { .. } | Message::Ack { .. } | Message::Snapshot { .. } => {}
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{new_doc, note_body, NOTE_BODY};
    use crate::MemoryStore;
    use yrs::{GetString, Text};

    fn ws() -> Workspace {
        Workspace::open(Box::new(MemoryStore::new()))
    }

    /// 模擬 UI 在某份文件打字，回傳 update。
    fn type_into(w: &mut Workspace, id: &str, text: &str) -> Vec<u8> {
        let d = new_doc();
        let state = w.load_doc(id).unwrap();
        d.transact_mut().apply_update(yrs::Update::decode_v1(&state).unwrap()).unwrap();
        let sv = d.transact().state_vector();
        let t = d.get_or_insert_text(NOTE_BODY);
        {
            let mut txn = d.transact_mut();
            let len = t.len(&txn);
            t.insert(&mut txn, len, text);
        }
        let u = d.transact().encode_state_as_update_v1(&sv);
        w.apply_update(id, &u).unwrap();
        u
    }

    /// 把訊息經過編碼、解碼（確保格式來回一致）再交給對方處理。
    fn deliver(to: &mut Workspace, msgs: Vec<Message>) -> Outcome {
        let mut all = Outcome::default();
        for m in msgs {
            let m = Message::decode(&m.encode()).unwrap();
            let o = to.sync_handle(m).unwrap();
            all.replies.extend(o.replies);
            all.applied.extend(o.applied);
        }
        all
    }

    /// 完整跑一次連線流程：client 送 Manifest，雙方來回直到沒有訊息。
    fn connect(client: &mut Workspace, server: &mut Workspace) {
        let mut to_server = vec![client.sync_manifest().unwrap()];
        for _ in 0..4 {
            let r = deliver(server, std::mem::take(&mut to_server));
            if r.replies.is_empty() {
                break;
            }
            to_server = deliver(client, r.replies).replies;
        }
    }

    #[test]
    fn roundtrip_all_kinds() {
        let msgs = vec![
            hello("room-1", "desktop"),
            Message::Welcome { version: 1, room: "room-1".into() },
            Message::Manifest { docs: vec![("a".into(), vec![1, 2]), ("工作區".into(), vec![])] },
            Message::SyncStep1 { doc: "a".into(), sv: vec![0] },
            Message::SyncStep2 { doc: "a".into(), update: vec![1, 2, 3] },
            Message::Update { doc: "b".into(), update: vec![9; 300] },
            Message::Awareness { payload: vec![] },
            Message::Error { code: "version".into(), message: "不支援".into() },
            auth("tok_abc"),
            Message::Access { role: "editor".into(), docs: vec![] },
            Message::Access { role: "".into(), docs: vec![("n1".into(), "viewer".into()), ("資料庫".into(), "editor".into())] },
        ];
        for m in msgs {
            assert_eq!(Message::decode(&m.encode()).unwrap(), m);
        }
    }

    #[test]
    fn rejects_bad_frames() {
        assert!(Message::decode(b"").is_err());
        assert!(Message::decode(b"XX\x01\x00\x05").is_err(), "magic");
        let mut m = Message::Update { doc: "a".into(), update: vec![1] }.encode();
        m[3] = FLAG_ENCRYPTED;
        assert!(Message::decode(&m).is_err(), "還不支援加密");
        m[3] = 0;
        m[2] = 99;
        assert!(Message::decode(&m).is_err(), "不支援的版本");
        let mut h = hello("r", "c").encode();
        h[2] = 99;
        assert!(Message::decode(&h).is_ok(), "Hello 任何版本都要能讀");
        let full = Message::Update { doc: "a".into(), update: vec![1, 2, 3] }.encode();
        assert!(Message::decode(&full[..full.len() - 1]).is_err(), "截斷");
    }

    #[test]
    fn version_negotiation() {
        assert_eq!(negotiate(1, 1), None, "v1（沒有登入）的客戶端不能連");
        assert_eq!(negotiate(1, 2), Some(2));
        assert_eq!(negotiate(1, 5), Some(PROTOCOL_VERSION));
        assert_eq!(negotiate(PROTOCOL_VERSION + 1, 9), None, "對方太新");
    }

    #[test]
    fn v1_messages_are_rejected() {
        let mut m = Message::Update { doc: "a".into(), update: vec![1] }.encode();
        m[2] = 1;
        assert!(Message::decode(&m).is_err());
    }

    #[test]
    fn first_connect_merges_both_ways() {
        let (mut client, mut server) = (ws(), ws());
        type_into(&mut client, "n1", "client 寫的");
        type_into(&mut server, "n2", "server 上已經有的");
        type_into(&mut server, "n1", "server 也寫了 n1。");
        connect(&mut client, &mut server);
        for w in [&mut client, &mut server] {
            let n1 = note_body(w.doc("n1").unwrap());
            assert!(n1.contains("client 寫的") && n1.contains("server 也寫了 n1。"), "{n1}");
            assert_eq!(note_body(w.doc("n2").unwrap()), "server 上已經有的");
        }
        // 再連一次：已經一致，不會再送 SyncStep2
        let r = deliver(&mut server, vec![client.sync_manifest().unwrap()]);
        assert!(r.replies.iter().all(|m| matches!(m, Message::SyncStep1 { .. })), "{:?}", r.replies);
    }

    #[test]
    fn live_updates_and_offline_edits() {
        let (mut a, mut b, mut server) = (ws(), ws(), ws());
        connect(&mut a, &mut server);
        connect(&mut b, &mut server);

        // a 即時修改 → server 套用 → 轉播給 b
        let u = type_into(&mut a, "n1", "即時");
        let r = deliver(&mut server, vec![Message::Update { doc: "n1".into(), update: u }]);
        assert_eq!(r.applied.len(), 1);
        let to_b: Vec<Message> = r.applied.into_iter().map(|(doc, update)| Message::Update { doc, update }).collect();
        let rb = deliver(&mut b, to_b);
        assert_eq!(rb.applied[0].0, "n1", "client 收到的 update 要轉給 UI");
        assert_eq!(note_body(b.doc("n1").unwrap()), "即時");

        // b 離線時修改，a 也修改；重新連線後三邊一致
        type_into(&mut b, "n1", "（b 離線）");
        let u = type_into(&mut a, "n1", "（a 線上）");
        deliver(&mut server, vec![Message::Update { doc: "n1".into(), update: u }]);
        connect(&mut b, &mut server);
        connect(&mut a, &mut server);
        let s = note_body(server.doc("n1").unwrap());
        assert!(s.contains("（b 離線）") && s.contains("（a 線上）"), "{s}");
        assert_eq!(note_body(a.doc("n1").unwrap()), s);
        assert_eq!(note_body(b.doc("n1").unwrap()), s);
        let t = b.doc("n1").unwrap().get_or_insert_text(NOTE_BODY);
        assert_eq!(t.get_string(&b.doc("n1").unwrap().transact()), s);
    }

    #[test]
    fn rejects_bad_doc_ids_from_peer() {
        let mut server = ws();
        let r = server.sync_handle(Message::Update { doc: "../etc".into(), update: vec![1, 0, 0] });
        assert!(r.is_err());
        let r = server.sync_handle(Message::Manifest { docs: vec![("../x".into(), vec![])] });
        assert!(r.is_err());
    }
}
