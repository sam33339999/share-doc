//! E2EE 工作區的同步（協定 v3；設計見 docs/architecture.md 6.2）。
//!
//! 伺服器（[`SealedRoom`]）只存每份文件一串依序編號的密文紀錄，加上最多一份快照；看不懂內容，也不用 yrs。
//! 客戶端（[`Session`]）負責加解密、簽章、記住「Relay 已經有什麼」，以及在紀錄太長時上傳合併好的快照。
//!
//! ```text
//! client → Pull [(docId, 已經有到第幾筆)]   server → 每份文件 Entries { 快照?, 紀錄…, pending } → PullDone
//! client → Push { docId, id, sealed }       server → Ack { id, seq, pending }；其他連線收到 Entries
//! client → Snapshot { docId, upto, sealed } （pending 太多時，由剛好送出那一筆的 client 合併）
//! ```
//!
//! 每筆密文：`crypto::encrypt(文件金鑰, aad, yjs update)`，aad = 用途 + room + 文件 ID + 世代，
//! 再用作者的 Ed25519 簽 `aad | 密文`。作者欄位由伺服器依登入身分填，client 不能冒充別人。

use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{StateVector, Update};

use crate::crypto::{self, AccountKeys, Key, PublicKeys};
use crate::sync::{Message, Outcome};
use crate::workspace::is_valid_doc_id;
use crate::{Error, Result, Workspace};

/// 一筆密文（紀錄或快照）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sealed {
    /// 金鑰世代。
    pub generation: u32,
    /// 作者的使用者 ID（伺服器依登入身分填）。
    pub author: String,
    /// `crypto::encrypt` 的結果。
    pub data: Vec<u8>,
    /// 作者對 `aad | data` 的 Ed25519 簽章。
    pub sig: Vec<u8>,
}

/// 密文的用途（放進 aad，紀錄不能被當成快照用，反之亦然）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    Entry,
    Snapshot,
    Awareness,
    /// 權限索引裡節點的標題和排序（給訪客的側欄）。
    Meta,
}

impl Purpose {
    fn tag(self) -> &'static [u8] {
        match self {
            Purpose::Entry => b"entry",
            Purpose::Snapshot => b"snapshot",
            Purpose::Awareness => b"awareness",
            Purpose::Meta => b"meta",
        }
    }
}

/// 加密時綁定的資料：用途、room、文件 ID、世代。
pub fn aad(purpose: Purpose, room: &str, doc: &str, generation: u32) -> Vec<u8> {
    let mut out = b"share-doc v3\0".to_vec();
    out.extend_from_slice(purpose.tag());
    out.push(0);
    out.extend_from_slice(room.as_bytes());
    out.push(0);
    out.extend_from_slice(doc.as_bytes());
    out.push(0);
    out.extend_from_slice(&generation.to_be_bytes());
    out
}

fn signed_bytes(aad: &[u8], data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(aad.len() + data.len());
    out.extend_from_slice(aad);
    out.extend_from_slice(data);
    out
}

// ───────────────────────────── 伺服器 ─────────────────────────────

/// 伺服器上 E2EE room 的儲存（SQLite 實作在 sd-storage）。
pub trait SealedStore: Send {
    /// 新增一筆紀錄，回傳它的編號（同一份文件內遞增，從 1 開始）。
    fn append(&mut self, doc: &str, sealed: &Sealed) -> Result<u64>;
    /// 目前的快照（取代到第幾筆, 快照）。
    fn snapshot(&self, doc: &str) -> Result<Option<(u64, Sealed)>>;
    /// 編號大於 `after` 的紀錄，依編號排序。
    fn entries_after(&self, doc: &str, after: u64) -> Result<Vec<(u64, Sealed)>>;
    /// 換成新的快照，並刪掉第 `upto` 筆（含）以前的紀錄。
    fn put_snapshot(&mut self, doc: &str, upto: u64, sealed: &Sealed) -> Result<()>;
    /// 有紀錄或快照的文件。
    fn docs(&self) -> Result<Vec<String>>;
    /// 最後一筆的編號（沒有紀錄時是快照取代到的編號，都沒有是 0）。
    fn last_seq(&self, doc: &str) -> Result<u64>;
    /// 快照之後還有幾筆紀錄。
    fn pending(&self, doc: &str) -> Result<u32>;

    // 加密過的 blob：ID 由客戶端決定（見 [`blob_relay_id`]），伺服器不驗證內容。
    fn put_blob(&mut self, id: &str, data: &[u8]) -> Result<()>;
    fn get_blob(&self, id: &str) -> Result<Option<Vec<u8>>>;
    fn has_blob(&self, id: &str) -> Result<bool>;
    fn list_blobs(&self) -> Result<Vec<String>>;
    fn delete_blob(&mut self, id: &str) -> Result<bool>;
}

/// 測試用、記憶體裡的 [`SealedStore`]。
#[derive(Default)]
pub struct MemorySealedStore {
    docs: BTreeMap<String, MemDoc>,
    blobs: BTreeMap<String, Vec<u8>>,
}

#[derive(Default)]
struct MemDoc {
    next: u64,
    snapshot: Option<(u64, Sealed)>,
    entries: BTreeMap<u64, Sealed>,
}

impl MemorySealedStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SealedStore for MemorySealedStore {
    fn append(&mut self, doc: &str, sealed: &Sealed) -> Result<u64> {
        let d = self.docs.entry(doc.to_owned()).or_default();
        d.next += 1;
        d.entries.insert(d.next, sealed.clone());
        Ok(d.next)
    }
    fn snapshot(&self, doc: &str) -> Result<Option<(u64, Sealed)>> {
        Ok(self.docs.get(doc).and_then(|d| d.snapshot.clone()))
    }
    fn entries_after(&self, doc: &str, after: u64) -> Result<Vec<(u64, Sealed)>> {
        Ok(self.docs.get(doc).map(|d| d.entries.range(after + 1..).map(|(k, v)| (*k, v.clone())).collect()).unwrap_or_default())
    }
    fn put_snapshot(&mut self, doc: &str, upto: u64, sealed: &Sealed) -> Result<()> {
        let d = self.docs.entry(doc.to_owned()).or_default();
        d.snapshot = Some((upto, sealed.clone()));
        d.entries.retain(|k, _| *k > upto);
        d.next = d.next.max(upto);
        Ok(())
    }
    fn docs(&self) -> Result<Vec<String>> {
        Ok(self.docs.keys().cloned().collect())
    }
    fn last_seq(&self, doc: &str) -> Result<u64> {
        Ok(self.docs.get(doc).map(|d| d.next).unwrap_or(0))
    }
    fn pending(&self, doc: &str) -> Result<u32> {
        Ok(self.docs.get(doc).map(|d| d.entries.len() as u32).unwrap_or(0))
    }
    fn put_blob(&mut self, id: &str, data: &[u8]) -> Result<()> {
        self.blobs.insert(id.to_owned(), data.to_vec());
        Ok(())
    }
    fn get_blob(&self, id: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.blobs.get(id).cloned())
    }
    fn has_blob(&self, id: &str) -> Result<bool> {
        Ok(self.blobs.contains_key(id))
    }
    fn list_blobs(&self) -> Result<Vec<String>> {
        Ok(self.blobs.keys().cloned().collect())
    }
    fn delete_blob(&mut self, id: &str) -> Result<bool> {
        Ok(self.blobs.remove(id).is_some())
    }
}

/// 伺服器上的 E2EE room：處理 Pull / Push / Snapshot。權限檢查由呼叫端（Relay）負責。
pub struct SealedRoom {
    pub store: Box<dyn SealedStore>,
}

/// 一則訊息最多帶多少筆紀錄（太多就分成好幾則 Entries）。
const ENTRIES_PER_MESSAGE: usize = 500;

impl SealedRoom {
    pub fn new(store: Box<dyn SealedStore>) -> Self {
        SealedRoom { store }
    }

    /// 回應 Pull：client 列出的文件從它有的地方接著送；client 沒列的文件從頭送。最後是 PullDone。
    pub fn pull(&self, docs: &[(String, u64)], can_read: impl Fn(&str) -> bool) -> Result<Vec<Message>> {
        let mut have: HashMap<&str, u64> = HashMap::new();
        for (doc, seq) in docs {
            if !is_valid_doc_id(doc) {
                return Err(Error::Invalid(format!("doc id: {doc}")));
            }
            have.insert(doc, *seq);
        }
        let mut out = vec![];
        for doc in self.store.docs()? {
            if !can_read(&doc) {
                continue;
            }
            let after = have.get(doc.as_str()).copied().unwrap_or(0);
            if after >= self.store.last_seq(&doc)? {
                continue;
            }
            let pending = self.store.pending(&doc)?;
            let (snapshot, after) = match self.store.snapshot(&doc)? {
                Some((upto, s)) if upto > after => (Some((upto, s)), upto),
                _ => (None, after),
            };
            let entries = self.store.entries_after(&doc, after)?;
            let mut chunks = entries.chunks(ENTRIES_PER_MESSAGE);
            out.push(Message::Entries { doc: doc.clone(), snapshot, entries: chunks.next().map(<[_]>::to_vec).unwrap_or_default(), pending });
            for chunk in chunks {
                out.push(Message::Entries { doc: doc.clone(), snapshot: None, entries: chunk.to_vec(), pending });
            }
        }
        out.push(Message::PullDone);
        Ok(out)
    }

    /// 收下一筆紀錄。`author` 是登入的使用者（覆蓋 client 填的），`generation` 是 room 目前的金鑰世代：
    /// 舊世代的金鑰可能已經在被移除的人手上，不再接受。回傳（編號, 快照之後還有幾筆）。
    pub fn push(&mut self, doc: &str, mut sealed: Sealed, author: &str, generation: u32) -> Result<(u64, u32)> {
        if !is_valid_doc_id(doc) {
            return Err(Error::Invalid(format!("doc id: {doc}")));
        }
        if sealed.generation != generation {
            return Err(Error::Invalid(format!("金鑰已經換成第 {generation} 代，請重新連線")));
        }
        sealed.author = author.to_owned();
        let seq = self.store.append(doc, &sealed)?;
        Ok((seq, self.store.pending(doc)?))
    }

    /// 換上新的快照。比現有的快照舊（另一個 client 先合併了）或超過最後一筆就拒絕。
    pub fn snapshot(&mut self, doc: &str, upto: u64, mut sealed: Sealed, author: &str, generation: u32) -> Result<()> {
        if !is_valid_doc_id(doc) {
            return Err(Error::Invalid(format!("doc id: {doc}")));
        }
        if sealed.generation != generation {
            return Err(Error::Invalid(format!("金鑰已經換成第 {generation} 代，請重新連線")));
        }
        if upto > self.store.last_seq(doc)? {
            return Err(Error::Invalid("快照超過最後一筆紀錄".into()));
        }
        if self.store.snapshot(doc)?.is_some_and(|(u, _)| u >= upto) {
            return Err(Error::Invalid("已經有更新的快照".into()));
        }
        sealed.author = author.to_owned();
        self.store.put_snapshot(doc, upto, &sealed)
    }
}

// ───────────────────────────── 客戶端 ─────────────────────────────

/// 某份文件快照之後的紀錄超過這個數字，就由剛好送出那一筆的 client 合併。
pub const COMPACT_AFTER: u32 = 200;

/// 每份文件記住的同步狀態（要存起來，下次開 App 接著用）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
struct DocState {
    /// 已經收到第幾筆。
    seq: u64,
    /// Relay 一定已經有的部分（收到的、送出且被確認的）。十六進位的 state vector。
    acked: String,
    /// 有還沒被確認的本地修改。
    dirty: bool,
}

#[derive(Default)]
struct DocCursor {
    seq: u64,
    acked: StateVector,
    /// 本地修改的計數；`acked_rev` 是被確認的最後一個。
    rev: u64,
    acked_rev: u64,
    pending: u32,
}

impl DocCursor {
    fn dirty(&self) -> bool {
        self.rev > self.acked_rev
    }
}

/// 送出還沒被確認的修改。
struct InFlight {
    doc: String,
    sv: StateVector,
    rev: u64,
}

/// 客戶端的 E2EE 同步狀態：金鑰、每份文件收到哪裡、送出的修改有沒有被確認。
pub struct Session {
    room: String,
    me: String,
    keys: AccountKeys,
    /// 工作區金鑰（世代 → 金鑰）。
    workspace_keys: BTreeMap<u32, Key>,
    generation: u32,
    /// 成員的公鑰（使用者 ID → 用過的公鑰），驗證簽章用。
    signers: HashMap<String, Vec<PublicKeys>>,
    /// 訪客：沒有工作區金鑰，只有分享給他的那幾份文件的金鑰（(文件 ID, 世代) → DK）。
    guest_docs: HashMap<(String, u32), Key>,
    /// 訪客：分享的頁面用到的圖片（明文 ID → (Relay 上的 ID, 世代 → 金鑰)）。
    guest_blobs: HashMap<String, (String, BTreeMap<u32, Key>)>,
    docs: HashMap<String, DocCursor>,
    inflight: HashMap<u64, InFlight>,
    next_id: u64,
    /// Pull 的回應都收到了（之後的本地修改才即時送出）。
    pulled: bool,
    can_write: bool,
    /// 單篇權限可以編輯的文件（訪客、被提高權限的 viewer）。
    writable: std::collections::HashSet<String>,
    changed: bool,
}

fn sv_hex(sv: &StateVector) -> String {
    hex::encode(sv.encode_v1())
}

fn sv_from_hex(s: &str) -> StateVector {
    hex::decode(s).ok().and_then(|b| StateVector::decode_v1(&b).ok()).unwrap_or_default()
}

fn update_sv(update: &[u8]) -> Result<StateVector> {
    Ok(Update::decode_v1(update).map_err(|e| Error::InvalidUpdate(e.to_string()))?.state_vector())
}

impl Session {
    /// `me` 是自己的使用者 ID；`state` 是上次 [`Session::export_state`] 存下來的（第一次是空的）。
    pub fn new(room: &str, me: &str, keys: AccountKeys, state: &[u8]) -> Self {
        let mut docs = HashMap::new();
        if let Ok(saved) = serde_json::from_slice::<BTreeMap<String, DocState>>(state) {
            for (id, s) in saved {
                // dirty 的文件：讓 rev > acked_rev，連上後會送出差異
                docs.insert(id, DocCursor { seq: s.seq, acked: sv_from_hex(&s.acked), rev: s.dirty as u64, acked_rev: 0, pending: 0 });
            }
        }
        Session {
            room: room.to_owned(),
            me: me.to_owned(),
            keys,
            workspace_keys: BTreeMap::new(),
            generation: 0,
            signers: HashMap::new(),
            guest_docs: HashMap::new(),
            guest_blobs: HashMap::new(),
            docs,
            inflight: HashMap::new(),
            next_id: 1,
            pulled: false,
            can_write: false,
            writable: std::collections::HashSet::new(),
            changed: false,
        }
    }

    /// 加入一把工作區金鑰。最新的世代用來加密新的紀錄。
    pub fn add_workspace_key(&mut self, generation: u32, key: Key) {
        self.workspace_keys.insert(generation, key);
        self.generation = self.generation.max(generation);
    }

    /// 打開 Relay 上包給自己的工作區金鑰（`crypto::seal` 的結果）並加入。
    pub fn open_workspace_key(&mut self, generation: u32, wrapped: &[u8]) -> Result<()> {
        let raw = self.keys.open(wrapped)?;
        let key: Key = raw.as_slice().try_into().map_err(|_| Error::Invalid("工作區金鑰長度不對".into()))?;
        self.add_workspace_key(generation, key);
        Ok(())
    }

    pub fn generation(&self) -> u32 {
        self.generation
    }

    /// 某一代的工作區金鑰（補包給其他成員、換金鑰、加解密 blob 用）。
    pub fn workspace_key(&self, generation: u32) -> Option<Key> {
        self.workspace_keys.get(&generation).copied()
    }

    /// 有哪幾代的金鑰。
    pub fn generations(&self) -> Vec<u32> {
        self.workspace_keys.keys().copied().collect()
    }

    /// 自己的公鑰。
    pub fn public(&self) -> PublicKeys {
        self.keys.public()
    }

    /// 某位成員的公鑰（可以有好幾把：重設過金鑰的人，舊的紀錄還是用舊的簽）。
    pub fn add_signer(&mut self, user: &str, key: PublicKeys) {
        let list = self.signers.entry(user.to_owned()).or_default();
        if !list.contains(&key) {
            list.push(key);
        }
    }

    pub fn set_can_write(&mut self, can_write: bool) {
        self.can_write = can_write;
    }

    /// 單篇權限可以編輯的文件（Access 的 docs 裡 editor 以上的）。
    pub fn set_writable(&mut self, docs: impl IntoIterator<Item = String>) {
        self.writable = docs.into_iter().collect();
    }

    /// 可以送出這份文件的修改：有寫入權限，也有金鑰（訪客只有分享給他的文件的金鑰）。
    fn may_write(&self, doc: &str) -> bool {
        (self.can_write || self.writable.contains(doc)) && self.has_doc_key(doc)
    }

    /// 斷線：之後的修改先記著，下次連上 Pull 完再送。送出但沒被確認的，下次會再送一次（CRDT 重複套用沒關係）。
    pub fn disconnected(&mut self) {
        self.pulled = false;
        self.inflight.clear();
    }

    /// 同步狀態有沒有變（呼叫端據此決定要不要存檔）；呼叫 [`Session::export_state`] 後歸零。
    pub fn changed(&self) -> bool {
        self.changed
    }

    pub fn export_state(&mut self) -> Vec<u8> {
        self.changed = false;
        let saved: BTreeMap<&String, DocState> = self.docs.iter().map(|(id, c)| (id, DocState { seq: c.seq, acked: sv_hex(&c.acked), dirty: c.dirty() })).collect();
        serde_json::to_vec(&saved).expect("JSON 編碼不會失敗")
    }

    fn doc_key(&self, generation: u32, doc: &str) -> Result<Key> {
        if let Some(wk) = self.workspace_keys.get(&generation) {
            return Ok(crypto::doc_key(wk, generation, doc));
        }
        self.guest_docs.get(&(doc.to_owned(), generation)).copied().ok_or_else(|| Error::Invalid(format!("沒有 {doc} 第 {generation} 代的金鑰")))
    }

    /// 這份文件目前這一代的金鑰（成員從工作區金鑰算；訪客要有人包給他）。
    pub fn has_doc_key(&self, doc: &str) -> bool {
        self.doc_key(self.generation, doc).is_ok()
    }

    /// 訪客：目前的世代（訪客沒有工作區金鑰，世代由 Relay 告訴他）。
    pub fn set_generation(&mut self, generation: u32) {
        self.generation = self.generation.max(generation);
    }

    /// 有沒有工作區金鑰（成員）。訪客只有個別文件的金鑰。
    pub fn is_member(&self) -> bool {
        !self.workspace_keys.is_empty()
    }

    /// 訪客：加入一包別人包給自己的金鑰（見 [`GuestBundle`]）。回傳是不是新的東西。
    pub fn add_guest_bundle(&mut self, item: &str, bundle: &GuestBundle) -> bool {
        let mut new = false;
        if let Some(doc) = item_target(item, "doc:") {
            for (g, k) in &bundle.keys {
                new |= self.guest_docs.insert((doc.to_owned(), *g), *k).is_none();
            }
        } else if let Some(plain) = item_target(item, "blob:") {
            let e = self.guest_blobs.entry(plain.to_owned()).or_insert_with(|| (bundle.relay.clone().unwrap_or_default(), BTreeMap::new()));
            for (g, k) in &bundle.keys {
                new |= e.1.insert(*g, *k).is_none();
            }
        }
        new
    }

    /// 訪客：打開別人包給自己的一包金鑰（`crypto::seal` 的 JSON [`GuestBundle`]）。回傳是不是有新的金鑰。
    pub fn open_guest_item(&mut self, item: &str, wrapped: &[u8]) -> Result<bool> {
        let raw = self.keys.open(wrapped)?;
        let bundle: GuestBundle = serde_json::from_slice(&raw).map_err(|e| Error::Invalid(format!("金鑰包格式錯誤：{e}")))?;
        Ok(self.add_guest_bundle(item, &bundle))
    }

    /// 訪客：圖片的 Relay ID 和金鑰。
    pub fn guest_blob(&self, plain_id: &str) -> Option<&(String, BTreeMap<u32, Key>)> {
        self.guest_blobs.get(plain_id)
    }

    /// 加密節點的標題、排序（JSON），格式 `varuint 世代 | 密文`。
    pub fn seal_meta(&self, doc: &str, meta: &[u8]) -> Result<Vec<u8>> {
        let g = self.generation;
        let mut out = vec![];
        yrs::encoding::write::Write::write_var(&mut out, g);
        out.extend_from_slice(&crypto::encrypt(&self.doc_key(g, doc)?, &aad(Purpose::Meta, &self.room, doc, g), meta));
        Ok(out)
    }

    pub fn open_meta(&self, doc: &str, sealed: &[u8]) -> Result<Vec<u8>> {
        use yrs::encoding::read::{Cursor, Read};
        let mut c = Cursor::new(sealed);
        let g: u32 = c.read_var().map_err(|_| Error::Invalid("標題格式錯誤".into()))?;
        crypto::decrypt(&self.doc_key(g, doc)?, &aad(Purpose::Meta, &self.room, doc, g), &sealed[c.next..])
    }

    fn seal(&self, purpose: Purpose, doc: &str, plaintext: &[u8]) -> Result<Sealed> {
        let generation = self.generation;
        let aad = aad(purpose, &self.room, doc, generation);
        let data = crypto::encrypt(&self.doc_key(generation, doc)?, &aad, plaintext);
        let sig = self.keys.sign(&signed_bytes(&aad, &data)).to_vec();
        Ok(Sealed { generation, author: self.me.clone(), data, sig })
    }

    fn open(&self, purpose: Purpose, doc: &str, s: &Sealed) -> Result<Vec<u8>> {
        let aad = aad(purpose, &self.room, doc, s.generation);
        let signed = signed_bytes(&aad, &s.data);
        let ok = self.signers.get(&s.author).is_some_and(|keys| keys.iter().any(|k| crypto::verify(k, &signed, &s.sig)));
        if !ok {
            return Err(Error::Invalid(format!("{doc} 的一筆修改簽章不對（作者 {}）", s.author)));
        }
        crypto::decrypt(&self.doc_key(s.generation, doc)?, &aad, &s.data)
    }

    /// 連上（收到 Welcome 和 Mode）後送的 Pull。
    pub fn pull(&mut self, ws: &mut Workspace) -> Result<Message> {
        self.pulled = false;
        let mut docs: Vec<(String, u64)> = self.docs.iter().map(|(id, c)| (id.clone(), c.seq)).collect();
        for id in ws.list_docs()? {
            if !self.docs.contains_key(&id) {
                docs.push((id, 0));
            }
        }
        docs.sort();
        Ok(Message::Pull { docs })
    }

    /// 本地的修改（UI 送來、已經套用到 `ws`）。Pull 完成、可以寫的時候回傳要送出的 Push。
    pub fn local(&mut self, doc: &str, update: &[u8]) -> Result<Option<Message>> {
        let c = self.docs.entry(doc.to_owned()).or_default();
        c.rev += 1;
        let rev = c.rev;
        self.changed = true;
        if !self.pulled || !self.may_write(doc) {
            return Ok(None);
        }
        let sv = update_sv(update)?;
        Ok(Some(self.push(doc, update, sv, rev)?))
    }

    fn push(&mut self, doc: &str, update: &[u8], sv: StateVector, rev: u64) -> Result<Message> {
        let sealed = self.seal(Purpose::Entry, doc, update)?;
        let id = self.next_id;
        self.next_id += 1;
        self.inflight.insert(id, InFlight { doc: doc.to_owned(), sv, rev });
        Ok(Message::Push { doc: doc.to_owned(), id, sealed })
    }

    /// 處理伺服器送來的 E2EE 訊息：套用收到的修改，回傳要送出的訊息（Push、Snapshot）。
    pub fn receive(&mut self, ws: &mut Workspace, msg: Message) -> Result<Outcome> {
        let mut out = Outcome::default();
        match msg {
            Message::Entries { doc, snapshot, entries, pending } => {
                if !is_valid_doc_id(&doc) {
                    return Err(Error::Invalid(format!("doc id: {doc}")));
                }
                let mut seq = self.docs.get(&doc).map(|c| c.seq).unwrap_or(0);
                let mut updates = vec![];
                let mut svs = vec![];
                if let Some((upto, s)) = &snapshot
                    && *upto > seq
                {
                    let u = self.open(Purpose::Snapshot, &doc, s)?;
                    svs.push(update_sv(&u)?);
                    updates.push(u);
                    seq = *upto;
                }
                for (n, s) in &entries {
                    if *n <= seq {
                        continue;
                    }
                    let u = self.open(Purpose::Entry, &doc, s)?;
                    svs.push(update_sv(&u)?);
                    updates.push(u);
                    seq = *n;
                }
                // 全部解開、驗證過才套用（中間有一筆不對就整則不收，下次從原本的地方重來）
                for u in updates {
                    ws.apply_update(&doc, &u)?;
                    out.applied.push((doc.clone(), u));
                }
                let c = self.docs.entry(doc.clone()).or_default();
                for sv in svs {
                    c.acked.merge(sv);
                }
                c.seq = seq;
                c.pending = pending;
                self.changed = true;
            }
            Message::PullDone => {
                self.pulled = true;
                {
                    // 有本地修改（或 Relay 不一定有的部分）的文件：送出 Relay 缺的差異
                    for id in ws.list_docs()? {
                        if !self.may_write(&id) {
                            continue;
                        }
                        let sv = StateVector::decode_v1(&ws.state_vector(&id)?).map_err(|e| Error::InvalidUpdate(e.to_string()))?;
                        let c = self.docs.entry(id.clone()).or_default();
                        if !c.dirty() && c.acked == sv {
                            continue;
                        }
                        let diff = ws.diff_for(&id, &c.acked.encode_v1())?;
                        let rev = c.rev;
                        if diff == [0, 0] {
                            c.acked_rev = rev;
                            continue;
                        }
                        out.replies.push(self.push(&id, &diff, sv, rev)?);
                    }
                    // 被冷落太久的文件（之前合併的人離線了）：順便合併
                    let stale: Vec<String> = self.docs.iter().filter(|(id, c)| c.pending >= COMPACT_AFTER * 2 && self.may_write(id)).map(|(id, _)| id.clone()).collect();
                    for id in stale {
                        out.replies.push(self.compact(ws, &id)?);
                    }
                }
            }
            Message::Ack { id, doc, seq, pending } => {
                if let Some(f) = self.inflight.remove(&id) {
                    let c = self.docs.entry(f.doc).or_default();
                    c.acked.merge(f.sv);
                    c.acked_rev = c.acked_rev.max(f.rev);
                    // 編號連續才往前推（中間有別人的紀錄還沒收到時，等 Entries 來）
                    if seq == c.seq + 1 {
                        c.seq = seq;
                    }
                    c.pending = pending;
                    self.changed = true;
                    let merge = pending >= COMPACT_AFTER && c.seq == seq;
                    if merge && self.may_write(&doc) {
                        out.replies.push(self.compact(ws, &doc)?);
                    }
                }
            }
            _ => {}
        }
        Ok(out)
    }

    /// 把一份文件的完整狀態加密成快照（從明文轉換時上傳用）。
    pub fn seal_snapshot(&self, doc: &str, state: &[u8]) -> Result<Sealed> {
        self.seal(Purpose::Snapshot, doc, state)
    }

    /// 把整份文件加密成快照，取代到目前收到的最後一筆。
    fn compact(&mut self, ws: &mut Workspace, doc: &str) -> Result<Message> {
        let state = ws.diff_for(doc, &[])?;
        let upto = self.docs.get(doc).map(|c| c.seq).unwrap_or(0);
        let sealed = self.seal(Purpose::Snapshot, doc, &state)?;
        if let Some(c) = self.docs.get_mut(doc) {
            c.pending = 0;
        }
        Ok(Message::Snapshot { doc: doc.to_owned(), upto, sealed })
    }

    /// 加密游標：payload 開頭的「格式版本、旗標、文件 ID」（見 packages/host-api/src/presence.ts）留明文，
    /// Relay 才能依權限轉播；後面接著 varuint 世代 + 密文。
    pub fn seal_awareness(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let (header, doc) = awareness_header(payload)?;
        let generation = self.generation;
        let aad = aad(Purpose::Awareness, &self.room, &doc, generation);
        let ct = crypto::encrypt(&self.doc_key(generation, &doc)?, &aad, &payload[header..]);
        let mut out = payload[..header].to_vec();
        yrs::encoding::write::Write::write_var(&mut out, generation);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    /// [`Session::seal_awareness`] 的反向，還原成原本的 payload。
    pub fn open_awareness(&self, sealed: &[u8]) -> Result<Vec<u8>> {
        use yrs::encoding::read::{Cursor, Read};
        let (header, doc) = awareness_header(sealed)?;
        let mut c = Cursor::new(&sealed[header..]);
        let generation: u32 = c.read_var().map_err(|_| Error::Invalid("游標格式錯誤".into()))?;
        let rest = &sealed[header + c.next..];
        let plain = crypto::decrypt(&self.doc_key(generation, &doc)?, &aad(Purpose::Awareness, &self.room, &doc, generation), rest)?;
        let mut out = sealed[..header].to_vec();
        out.extend_from_slice(&plain);
        Ok(out)
    }
}

/// 游標 payload 開頭（格式版本、旗標、文件 ID）的長度和文件 ID。
fn awareness_header(payload: &[u8]) -> Result<(usize, String)> {
    use yrs::encoding::read::{Cursor, Read};
    let bad = || Error::Invalid("游標格式錯誤".into());
    let mut c = Cursor::new(payload);
    let _format: u32 = c.read_var().map_err(|_| bad())?;
    let _flags: u32 = c.read_var().map_err(|_| bad())?;
    let doc = c.read_string().map_err(|_| bad())?.to_owned();
    Ok((c.next, doc))
}

// ───────────────────────────── 訪客的金鑰 ─────────────────────────────

/// 包給訪客的一包金鑰（JSON，用訪客的公鑰 `crypto::seal`）。item 是 `g<世代>:doc:<文件 ID>` 或 `g<世代>:blob:<明文 ID>`：
/// 世代放在名稱裡，換金鑰之後 item 不一樣，會再包一次（內容是到那一代為止的所有金鑰）。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct GuestBundle {
    #[serde(with = "key_map")]
    pub keys: BTreeMap<u32, Key>,
    /// blob：Relay 上的 ID。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
}

mod key_map {
    use std::collections::BTreeMap;

    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    use crate::crypto::Key;

    pub fn serialize<S: Serializer>(m: &BTreeMap<u32, Key>, s: S) -> Result<S::Ok, S::Error> {
        let out: BTreeMap<String, String> = m.iter().map(|(g, k)| (g.to_string(), base64::engine::general_purpose::STANDARD.encode(k))).collect();
        out.serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<BTreeMap<u32, Key>, D::Error> {
        let raw = BTreeMap::<String, String>::deserialize(d)?;
        let mut out = BTreeMap::new();
        for (g, k) in raw {
            let g: u32 = g.parse().map_err(serde::de::Error::custom)?;
            let k = base64::engine::general_purpose::STANDARD.decode(k).map_err(serde::de::Error::custom)?;
            out.insert(g, k.as_slice().try_into().map_err(|_| serde::de::Error::custom("金鑰長度不對"))?);
        }
        Ok(out)
    }
}

/// `g3:doc:abc` → (3, "doc:abc")
pub fn item_name(generation: u32, what: &str) -> String {
    format!("g{generation}:{what}")
}

fn item_target<'a>(item: &'a str, kind: &str) -> Option<&'a str> {
    item.split_once(':').and_then(|(_, rest)| rest.strip_prefix(kind))
}

// ───────────────────────────── 分享連結的金鑰 ─────────────────────────────

/// 分享連結的金鑰對：從網址 `#k=` 後面的連結金鑰衍生（伺服器拿不到）。成員把那一頁的金鑰包給它的公鑰，
/// 拿到連結的人解開後改包給自己的帳號公鑰，不用等成員上線。
pub fn link_keys(link_secret: &Key) -> AccountKeys {
    let a = crypto::doc_key(link_secret, 0, "\0link:box");
    let b = crypto::doc_key(link_secret, 0, "\0link:sign");
    let mut raw = [0u8; 64];
    raw[..32].copy_from_slice(&a);
    raw[32..].copy_from_slice(&b);
    AccountKeys::from_bytes(&raw).expect("64 bytes")
}

/// 把包給連結的金鑰（`crypto::seal` 給 [`link_keys`] 的公鑰）改包給 `target`。
pub fn rewrap_link_item(link_secret: &Key, wrapped: &[u8], target: &PublicKeys) -> Result<Vec<u8>> {
    let raw = link_keys(link_secret).open(wrapped)?;
    Ok(crypto::seal(target, &raw))
}

// ───────────────────────────── 訪客上傳的圖片（收件匣） ─────────────────────────────

/// 收件匣的金鑰對：從工作區金鑰衍生，只有成員算得出私鑰。訪客把上傳的圖片的金鑰包給它的公鑰。
pub fn inbox_keys(workspace_key: &Key, generation: u32) -> AccountKeys {
    let a = crypto::doc_key(workspace_key, generation, "\0inbox:box");
    let b = crypto::doc_key(workspace_key, generation, "\0inbox:sign");
    let mut raw = [0u8; 64];
    raw[..32].copy_from_slice(&a);
    raw[32..].copy_from_slice(&b);
    AccountKeys::from_bytes(&raw).expect("64 bytes")
}

/// 收件匣裡的一筆（用收件匣的公鑰 seal 的 JSON）：哪張圖、在 Relay 上的哪個 ID、用哪把金鑰加密的。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct InboxRecord {
    pub plain: String,
    pub relay: String,
    pub key: String,
}

/// 訪客上傳圖片：用一把隨機金鑰加密（綁定明文 ID），回傳（Relay 上的 ID = 密文的 SHA-256, 密文, 給收件匣的紀錄）。
pub fn seal_guest_upload(inbox: &PublicKeys, plain_id: &str, data: &[u8]) -> (String, Vec<u8>, Vec<u8>) {
    use base64::Engine;
    let key = crypto::generate_key();
    let sealed = crypto::encrypt(&key, plain_id.as_bytes(), data);
    let relay = crate::blob::blob_id(&sealed);
    let record = InboxRecord { plain: plain_id.to_owned(), relay: relay.clone(), key: base64::engine::general_purpose::STANDARD.encode(key) };
    let record = crypto::seal(inbox, &serde_json::to_vec(&record).expect("JSON"));
    (relay, sealed, record)
}

/// 成員：打開收件匣的一筆。
pub fn open_inbox(inbox: &AccountKeys, record: &[u8]) -> Result<InboxRecord> {
    serde_json::from_slice(&inbox.open(record)?).map_err(|e| Error::Invalid(format!("收件匣的紀錄格式錯誤：{e}")))
}

/// 成員：用收件匣紀錄裡的金鑰解開訪客上傳的圖片。
pub fn open_guest_upload(record: &InboxRecord, sealed: &[u8]) -> Result<Vec<u8>> {
    use base64::Engine;
    let key: Key = base64::engine::general_purpose::STANDARD
        .decode(&record.key)
        .ok()
        .and_then(|k| k.as_slice().try_into().ok())
        .ok_or_else(|| Error::Invalid("收件匣的金鑰格式錯誤".into()))?;
    crypto::decrypt(&key, record.plain.as_bytes(), sealed)
}

// ───────────────────────────── blob ─────────────────────────────

/// E2EE 工作區的 blob 在 Relay 上的 ID：PRF(工作區的 blob 命名金鑰, 明文的 ID)（HKDF-Expand 當 PRF 用）。
/// 用明文的雜湊當 ID 的話，Relay 可以拿已知的圖比對你有沒有這張；命名金鑰固定用第一代工作區金鑰衍生，換金鑰後名稱不變。
pub fn blob_relay_id(first_workspace_key: &Key, plain_id: &str) -> String {
    hex::encode(crypto::doc_key(first_workspace_key, 0, &format!("\0blob-name:{plain_id}")))
}

/// 加密 blob：金鑰 = HKDF(這一代的工作區金鑰, 明文的 ID)，格式 `varuint 世代 | crypto::encrypt(...)`。
pub fn seal_blob(workspace_key: &Key, generation: u32, plain_id: &str, data: &[u8]) -> Vec<u8> {
    let k = blob_key(workspace_key, generation, plain_id);
    let mut out = vec![];
    yrs::encoding::write::Write::write_var(&mut out, generation);
    out.extend_from_slice(&crypto::encrypt(&k, plain_id.as_bytes(), data));
    out
}

/// 一個 blob 在某一代的金鑰（成員從工作區金鑰算；訪客拿到的是包給他的這把）。
pub fn blob_key(workspace_key: &Key, generation: u32, plain_id: &str) -> Key {
    crypto::doc_key(workspace_key, generation, &format!("\0blob:{plain_id}"))
}

/// [`seal_blob`] 的反向。`key_for` 依世代給工作區金鑰。解開後還要驗證 SHA-256 等於 `plain_id`（呼叫端負責）。
pub fn open_blob(key_for: impl Fn(u32) -> Option<Key>, plain_id: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    open_blob_keyed(|g| key_for(g).map(|wk| blob_key(&wk, g, plain_id)), plain_id, sealed)
}

/// 同 [`open_blob`]，`blob_key_for` 直接給那一代的 blob 金鑰（訪客用）。
pub fn open_blob_keyed(blob_key_for: impl Fn(u32) -> Option<Key>, plain_id: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    use yrs::encoding::read::{Cursor, Read};
    let mut c = Cursor::new(sealed);
    let generation: u32 = c.read_var().map_err(|_| Error::Invalid("blob 格式錯誤".into()))?;
    let k = blob_key_for(generation).ok_or_else(|| Error::Invalid(format!("沒有這張圖第 {generation} 代的金鑰")))?;
    crypto::decrypt(&k, plain_id.as_bytes(), &sealed[c.next..])
}

#[cfg(test)]
mod tests;
