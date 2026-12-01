use std::collections::HashMap;

use yrs::updates::decoder::Decode;
use yrs::{Doc, Transact, Update};

use crate::blob::{blob_id, is_valid_blob_id, BlobRef};
use crate::schema::{encode_state, new_doc};
use crate::{Error, Result, Store};

/// 累積多少筆 update 後就合併成快照。
pub const COMPACT_THRESHOLD: u64 = 200;

/// 一個打開中的 workspace：持有所有已載入文件的 yrs 正本。
pub struct Workspace {
    store: Box<dyn Store>,
    docs: HashMap<String, Doc>,
    gifs: crate::media::GifCache,
    pub(crate) search: crate::search::IndexState,
    /// 版本歷史；沒有呼叫 [`Workspace::enable_history`] 時是 `None`（Relay）。
    pub(crate) history: Option<crate::history::History>,
}

pub fn is_valid_doc_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b':')
}

fn decode(update: &[u8]) -> Result<Update> {
    Update::decode_v1(update).map_err(|e| Error::InvalidUpdate(e.to_string()))
}

impl Workspace {
    pub fn open(store: Box<dyn Store>) -> Self {
        Self { store, docs: HashMap::new(), gifs: crate::media::GifCache::new(4), search: Default::default(), history: None }
    }

    fn check_id(id: &str) -> Result<()> {
        if is_valid_doc_id(id) { Ok(()) } else { Err(Error::Invalid(format!("doc id: {id}"))) }
    }

    /// 取得某份文件的 yrs 正本，必要時從儲存層載入。
    pub fn doc(&mut self, id: &str) -> Result<&Doc> {
        Self::check_id(id)?;
        if !self.docs.contains_key(id) {
            let doc = new_doc();
            {
                let mut txn = doc.transact_mut();
                for chunk in self.store.load_doc(id)? {
                    txn.apply_update(decode(&chunk)?)
                        .map_err(|e| Error::InvalidUpdate(e.to_string()))?;
                }
            }
            self.docs.insert(id.to_owned(), doc);
        }
        Ok(&self.docs[id])
    }

    /// 回傳文件的完整狀態（給 UI 建立 Y.Doc 用）。
    pub fn load_doc(&mut self, id: &str) -> Result<Vec<u8>> {
        Ok(encode_state(self.doc(id)?))
    }

    /// 套用一筆 update（UI 的修改、同步收到的修改），成功後才寫入儲存層。開了版本歷史時，必要時先存一個版本。
    pub fn apply_update(&mut self, id: &str, update: &[u8]) -> Result<()> {
        self.apply_update_inner(id, update, true)
    }

    /// 跟 [`Self::apply_update`] 一樣，但不自動存版本（只記下這份文件剛改過）。
    /// Web 版用在別的分頁送來的修改（那個分頁自己會存）和合併快照時重新套用的 update。
    pub fn apply_update_quiet(&mut self, id: &str, update: &[u8]) -> Result<()> {
        self.apply_update_inner(id, update, false)
    }

    fn apply_update_inner(&mut self, id: &str, update: &[u8], capture: bool) -> Result<()> {
        let parsed = decode(update)?;
        let checkpoint = self.history_before(id, capture)?;
        let doc = self.doc(id)?;
        doc.transact_mut()
            .apply_update(parsed)
            .map_err(|e| Error::InvalidUpdate(e.to_string()))?;
        self.search.dirty.insert(id.to_string());
        let pending = self.store.append_update(id, update)?;
        if let Some(c) = checkpoint {
            self.history_after(id, c)?;
        }
        if pending >= COMPACT_THRESHOLD {
            self.compact(id)?;
        }
        Ok(())
    }

    /// 把某份文件的 update log 合併成一個快照。
    pub fn compact(&mut self, id: &str) -> Result<()> {
        let state = encode_state(self.doc(id)?);
        self.store.write_snapshot(id, &state)
    }

    /// 所有文件 ID：儲存層裡的，加上已經載入記憶體的（排序、去重）。
    pub fn list_docs(&self) -> Result<Vec<String>> {
        let mut ids = self.store.list_docs()?;
        ids.extend(self.docs.keys().cloned());
        ids.sort();
        ids.dedup();
        Ok(ids)
    }

    /// 把外部保存的資料（快照 + update）載入記憶體，**不寫回儲存層**。
    /// Web 版開啟 workspace 時，用 IndexedDB 裡的資料呼叫這個函式。CRDT 是冪等的，重複載入沒有副作用。
    pub fn hydrate(&mut self, id: &str, chunks: &[Vec<u8>]) -> Result<()> {
        let parsed = chunks.iter().map(|c| decode(c)).collect::<Result<Vec<_>>>()?;
        self.search.dirty.insert(id.to_string());
        let doc = self.doc(id)?;
        let mut txn = doc.transact_mut();
        for u in parsed {
            txn.apply_update(u).map_err(|e| Error::InvalidUpdate(e.to_string()))?;
        }
        Ok(())
    }

    pub fn put_blob(&mut self, data: &[u8], mime: &str) -> Result<BlobRef> {
        let size = u32::try_from(data.len()).map_err(|_| Error::Invalid("blob 太大".into()))?;
        let id = blob_id(data);
        if !self.store.has_blob(&id)? {
            self.store.put_blob(&id, mime, data)?;
        }
        Ok(BlobRef { id, mime: mime.to_owned(), size })
    }

    pub fn get_blob(&self, id: &str) -> Result<Option<(String, Vec<u8>)>> {
        if !is_valid_blob_id(id) {
            return Err(Error::Invalid(format!("blob id: {id}")));
        }
        self.store.get_blob(id)
    }

    pub fn has_blob(&self, id: &str) -> Result<bool> {
        if !is_valid_blob_id(id) {
            return Err(Error::Invalid(format!("blob id: {id}")));
        }
        self.store.has_blob(id)
    }

    /// 取得解碼後的 GIF（有快取）。`bytes` 是 Web 版由 JS 傳入的 blob 內容；桌面版傳 None，從儲存層讀。
    pub fn gif(&mut self, id: &str, bytes: Option<&[u8]>) -> Result<std::sync::Arc<crate::media::Gif>> {
        self.gif_handle(id, bytes)?.resolve()
    }

    /// 跟 [`Workspace::gif`] 一樣，但解碼留給呼叫端在別的執行緒做（[`crate::media::GifHandle::resolve`]）。
    pub fn gif_handle(&mut self, id: &str, bytes: Option<&[u8]>) -> Result<crate::media::GifHandle> {
        if !is_valid_blob_id(id) {
            return Err(Error::Invalid(format!("blob id: {id}")));
        }
        let store = &self.store;
        self.gifs.handle(id, || match bytes {
            Some(b) => Ok(b.to_vec()),
            None => store.get_blob(id)?.map(|(_, d)| d).ok_or_else(|| Error::NotFound(format!("blob {id}"))),
        })
    }

    /// 所有 blob 的 ID（同步時比對雙方缺哪些）。
    pub fn list_blobs(&self) -> Result<Vec<String>> {
        self.store.list_blobs()
    }

    pub fn gif_cached(&self, id: &str) -> bool {
        self.gifs.contains(id)
    }

    /// 給其他模組（搜尋、匯出、Database 引擎）用的唯讀存取。
    pub fn store(&self) -> &dyn Store {
        self.store.as_ref()
    }

    pub(crate) fn store_mut(&mut self) -> &mut dyn Store {
        self.store.as_mut()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::{note_body, NOTE_BODY};
    use crate::schema::new_doc;
    use crate::MemoryStore;
    use yrs::{GetString, Text};

    fn edit(text: &str) -> Vec<u8> {
        let doc = new_doc();
        let t = doc.get_or_insert_text(NOTE_BODY);
        let mut txn = doc.transact_mut();
        t.insert(&mut txn, 0, text);
        txn.encode_update_v1()
    }

    #[test]
    fn apply_and_reload() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        ws.apply_update("n1", &edit("哈囉 world")).unwrap();
        assert_eq!(note_body(ws.doc("n1").unwrap()), "哈囉 world");

        let state = ws.load_doc("n1").unwrap();
        let doc = new_doc();
        doc.transact_mut().apply_update(Update::decode_v1(&state).unwrap()).unwrap();
        let t = doc.get_or_insert_text(NOTE_BODY);
        assert_eq!(t.get_string(&doc.transact()), "哈囉 world");
    }

    #[test]
    fn rejects_garbage_update_without_persisting() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        assert!(ws.apply_update("n1", &[0xff, 0x01, 0x02]).is_err());
        assert!(ws.store().load_doc("n1").unwrap().is_empty());
    }

    #[test]
    fn rejects_bad_ids() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        assert!(ws.doc("../x").is_err());
        assert!(ws.doc("").is_err());
        assert!(ws.get_blob("nope").is_err());
    }

    #[test]
    fn compaction_keeps_content() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        // 從同一份 Doc 連續編輯，產生大量 update
        let src = new_doc();
        let t = src.get_or_insert_text(NOTE_BODY);
        for i in 0..(COMPACT_THRESHOLD + 5) {
            let mut txn = src.transact_mut();
            t.insert(&mut txn, i as u32, "a");
            let u = txn.encode_update_v1();
            drop(txn);
            ws.apply_update("n1", &u).unwrap();
        }
        let chunks = ws.store().load_doc("n1").unwrap();
        assert_eq!(chunks.len(), 1 + 5, "快照 + 之後的 5 筆 update");
        let mut fresh = Workspace::open(Box::new(MemoryStore::new()));
        for c in &chunks {
            fresh.apply_update("n1", c).unwrap();
        }
        assert_eq!(note_body(fresh.doc("n1").unwrap()).len(), (COMPACT_THRESHOLD + 5) as usize);
    }

    #[test]
    fn hydrate_does_not_persist() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        ws.hydrate("n1", &[edit("外部資料")]).unwrap();
        assert_eq!(note_body(ws.doc("n1").unwrap()), "外部資料");
        assert!(ws.store().load_doc("n1").unwrap().is_empty());
        assert_eq!(ws.list_docs().unwrap(), vec!["n1".to_string()]);
        assert!(ws.hydrate("n2", &[vec![0xff]]).is_err());
    }

    #[test]
    fn blobs_are_content_addressed() {
        let mut ws = Workspace::open(Box::new(MemoryStore::new()));
        let a = ws.put_blob(b"img", "image/png").unwrap();
        let b = ws.put_blob(b"img", "image/png").unwrap();
        assert_eq!(a, b);
        assert_eq!(ws.get_blob(&a.id).unwrap().unwrap().1, b"img");
    }
}
