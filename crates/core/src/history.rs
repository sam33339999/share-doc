//! 版本歷史：筆記和資料列的正文（`body`）以前的樣子。每台裝置各自保存，不同步（見 docs/architecture.md 4.4）。
//!
//! 什麼時候存（自動）：一段編輯開始之前，先把「開始前」的正文存下來。
//! - 一段編輯 = 這份文件的修改之間沒有停超過 [`IDLE_MS`]；連續改超過 [`SESSION_MS`] 也切一段。
//! - 本機的修改、同步收到的別人的修改都算（所以「同步之前」的樣子也會留下來）。
//! - 剛打開 App 後第一次改某份文件也算新的一段。
//! - 跟上一個版本內容一樣、或正文是空的就不存。
//!
//! 另外使用者可以手動存一個版本（可以命名），還原之前也會先把目前的內容存起來。
//!
//! 保留規則（[`prune_plan`]）：手動存的和取了名字的一直留著；其他的一天內全留，一週內每小時留最新的一個，
//! 90 天內每天一個，再更早每週一個，每份文件最多 [`MAX_AUTO_VERSIONS`] 個。

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use yrs::{Doc, GetString, ReadTxn, Transact};

use crate::schema::NOTE_BODY;
use crate::{Result, Workspace};

/// 停多久沒改就算新的一段編輯。
pub const IDLE_MS: i64 = 5 * 60 * 1000;
/// 一段編輯最長多久（一直改不停時，每隔這麼久也存一個版本）。
pub const SESSION_MS: i64 = 30 * 60 * 1000;
/// 每份文件最多留幾個自動存的版本（手動存的不算）。
pub const MAX_AUTO_VERSIONS: usize = 300;

const HOUR: i64 = 60 * 60 * 1000;
const DAY: i64 = 24 * HOUR;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub enum VersionKind {
    /// 一段編輯開始前自動存的。
    Auto,
    /// 使用者手動存的（不會被自動清掉）。
    Manual,
    /// 還原別的版本之前，先把當時的內容存起來。
    Restore,
}

/// 版本的基本資料（列表用，不含內容）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct VersionMeta {
    pub id: String,
    pub doc_id: String,
    /// 這個內容最後被修改的時間（毫秒）；不知道的時候是存下來的時間。
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub time: i64,
    pub kind: VersionKind,
    /// 使用者取的名字。
    pub name: Option<String>,
    /// 正文的字數（Unicode 字元）。
    pub size: u32,
}

/// 一個版本：基本資料加上當時的正文（Markdown）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
#[serde(rename_all = "camelCase")]
pub struct Version {
    #[serde(flatten)]
    pub meta: VersionMeta,
    pub text: String,
}

impl Version {
    pub fn new(doc_id: &str, time: i64, kind: VersionKind, name: Option<String>, text: String) -> Self {
        // ID 用時間開頭，照字串排序就是照時間排序；後面的亂數避免同一毫秒撞在一起
        let id = format!("{:013}-{:08x}", time.max(0), fastrand::u32(..));
        let size = text.chars().count() as u32;
        Self { meta: VersionMeta { id, doc_id: doc_id.to_owned(), time, kind, name, size }, text }
    }
}

/// 文件的正文；不是筆記（沒有 `body`）時是 `None`。
pub fn body_text(doc: &Doc) -> Option<String> {
    let txn = doc.transact();
    txn.get_text(NOTE_BODY).map(|t| t.get_string(&txn))
}

/// 名字整理：去掉前後空白，空字串當成沒有名字，最長 200 字。
pub fn clean_name(name: Option<&str>) -> Option<String> {
    let n = name?.trim();
    if n.is_empty() { None } else { Some(n.chars().take(200).collect()) }
}

#[derive(Debug, Clone, Copy)]
struct Activity {
    /// 這一段編輯開始的時間。
    start: i64,
    /// 最後一次修改的時間。
    last: i64,
}

/// 記錄每份文件最近什麼時候改過（只在記憶體裡；重新打開 App 後第一次修改就是新的一段）。
#[derive(Debug, Default)]
pub struct Tracker {
    docs: HashMap<String, Activity>,
}

impl Tracker {
    /// 現在收到的修改要不要先存一個版本：要的話回傳 `Some(上一次修改的時間)`（不知道時是 `None`）。
    pub fn due(&self, doc_id: &str, now: i64) -> Option<Option<i64>> {
        match self.docs.get(doc_id) {
            None => Some(None),
            Some(a) if now - a.last >= IDLE_MS || now - a.start >= SESSION_MS => Some(Some(a.last)),
            Some(_) => None,
        }
    }

    /// 記下這份文件在 `now` 改過；超過時間就開始新的一段。
    pub fn touch(&mut self, doc_id: &str, now: i64) {
        match self.docs.get_mut(doc_id) {
            Some(a) if now - a.last < IDLE_MS && now - a.start < SESSION_MS => a.last = now.max(a.last),
            _ => {
                self.docs.insert(doc_id.to_owned(), Activity { start: now, last: now });
            }
        }
    }
}

/// 要刪掉哪些版本（見模組說明的保留規則）。`versions` 是同一份文件的所有版本，順序不拘。
pub fn prune_plan(versions: &[VersionMeta], now: i64) -> Vec<String> {
    let mut auto: Vec<&VersionMeta> = versions.iter().filter(|v| v.kind != VersionKind::Manual && v.name.is_none()).collect();
    // 新的在前；同一個區間只留最新的那個
    auto.sort_by(|a, b| b.time.cmp(&a.time).then_with(|| b.id.cmp(&a.id)));
    let mut seen = HashSet::new();
    let mut kept = 0usize;
    let mut out = Vec::new();
    for v in auto {
        let age = now - v.time;
        let bucket = if age < DAY {
            None
        } else if age < 7 * DAY {
            Some((HOUR, v.time.div_euclid(HOUR)))
        } else if age < 90 * DAY {
            Some((DAY, v.time.div_euclid(DAY)))
        } else {
            Some((7 * DAY, v.time.div_euclid(7 * DAY)))
        };
        let keep = bucket.is_none_or(|b| seen.insert(b)) && kept < MAX_AUTO_VERSIONS;
        if keep {
            kept += 1;
        } else {
            out.push(v.id.clone());
        }
    }
    out
}

/// Workspace 裡的版本歷史狀態。
pub struct History {
    tracker: Tracker,
    clock: Box<dyn Fn() -> i64 + Send>,
    /// 儲存層不保存版本時（Web 版），新的版本先放這裡，由 JS 拿走（[`Workspace::take_new_versions`]）存進 IndexedDB。
    outbox: Option<Vec<Version>>,
}

/// 修改套用前記下的東西（[`Workspace::history_before`]）。
pub(crate) struct Checkpoint {
    before: Option<String>,
    prev: Option<i64>,
    now: i64,
}

impl Workspace {
    /// 開啟版本歷史。`clock` 回傳現在的時間（毫秒）。
    /// 儲存層能保存版本（桌面版的 SQLite）就直接存進去；不能的話（Web 版）放在待取清單，由呼叫端自己存。
    pub fn enable_history(&mut self, clock: Box<dyn Fn() -> i64 + Send>) {
        let outbox = if self.store().supports_versions() { None } else { Some(Vec::new()) };
        self.history = Some(History { tracker: Tracker::default(), clock, outbox });
    }

    pub(crate) fn history_before(&mut self, id: &str, capture: bool) -> Result<Option<Checkpoint>> {
        let Some(h) = self.history.as_mut() else { return Ok(None) };
        let now = (h.clock)();
        let due = if capture { h.tracker.due(id, now) } else { None };
        let Some(prev) = due else {
            h.tracker.touch(id, now);
            return Ok(None);
        };
        let before = body_text(self.doc(id)?);
        Ok(Some(Checkpoint { before, prev, now }))
    }

    pub(crate) fn history_after(&mut self, id: &str, c: Checkpoint) -> Result<()> {
        let after = body_text(self.doc(id)?);
        // 正文沒變（只改了屬性、重複的 update）：不算開始編輯
        if after.is_none() || after == c.before {
            return Ok(());
        }
        if let Some(h) = self.history.as_mut() {
            h.tracker.touch(id, c.now);
        }
        match c.before {
            Some(text) if !text.is_empty() => {
                let v = Version::new(id, c.prev.unwrap_or(c.now), VersionKind::Auto, None, text);
                self.record_version(v, c.now, true)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// 存一個版本。`dedup`：跟這份文件最新的版本內容一樣就不存（回傳 `None`）。
    fn record_version(&mut self, v: Version, now: i64, dedup: bool) -> Result<Option<VersionMeta>> {
        let Some(h) = self.history.as_mut() else { return Ok(None) };
        if let Some(out) = h.outbox.as_mut() {
            // Web 版：JS 存的時候再跟 IndexedDB 裡最新的比對、套用保留規則
            let meta = v.meta.clone();
            out.push(v);
            return Ok(Some(meta));
        }
        let doc_id = v.meta.doc_id.clone();
        let latest = if dedup { self.store().list_versions(&doc_id)?.into_iter().next() } else { None };
        if let Some(latest) = latest
            && self.store().get_version(&latest.id)?.is_some_and(|l| l.text == v.text)
        {
            return Ok(None);
        }
        let meta = v.meta.clone();
        self.store_mut().add_version(&v)?;
        let drop = prune_plan(&self.store().list_versions(&doc_id)?, now);
        if !drop.is_empty() {
            self.store_mut().delete_versions(&drop)?;
        }
        Ok(Some(meta))
    }

    /// 把目前的正文存成一個版本。`Restore`（還原前先存）跟最新的版本一樣時不存，回傳 `None`。
    /// 不是筆記（沒有正文）或沒開版本歷史時也回傳 `None`。
    pub fn save_version(&mut self, doc_id: &str, kind: VersionKind, name: Option<&str>) -> Result<Option<VersionMeta>> {
        let Some(h) = self.history.as_ref() else { return Ok(None) };
        let now = (h.clock)();
        let Some(text) = body_text(self.doc(doc_id)?) else { return Ok(None) };
        if kind == VersionKind::Restore && text.is_empty() {
            return Ok(None);
        }
        let v = Version::new(doc_id, now, kind, clean_name(name), text);
        self.record_version(v, now, kind != VersionKind::Manual)
    }

    /// 某份文件的版本（新的在前，不含內容）。Web 版的版本在 IndexedDB，這裡是空的。
    pub fn list_versions(&self, doc_id: &str) -> Result<Vec<VersionMeta>> {
        self.store().list_versions(doc_id)
    }

    pub fn get_version(&self, id: &str) -> Result<Option<Version>> {
        self.store().get_version(id)
    }

    /// 改名或拿掉名字（取了名字的版本不會被自動清掉）。找不到時回傳 false。
    pub fn rename_version(&mut self, id: &str, name: Option<&str>) -> Result<bool> {
        let name = clean_name(name);
        self.store_mut().set_version_name(id, name.as_deref())
    }

    pub fn delete_version(&mut self, id: &str) -> Result<()> {
        self.store_mut().delete_versions(&[id.to_owned()])
    }

    /// Web 版：拿走還沒存進 IndexedDB 的新版本。
    pub fn take_new_versions(&mut self) -> Vec<Version> {
        self.history.as_mut().and_then(|h| h.outbox.as_mut()).map(std::mem::take).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(id: &str, time: i64, kind: VersionKind) -> VersionMeta {
        VersionMeta { id: id.into(), doc_id: "n1".into(), time, kind, name: None, size: 1 }
    }

    #[test]
    fn tracker_splits_sessions() {
        let mut t = Tracker::default();
        assert_eq!(t.due("a", 1000), Some(None), "第一次修改就是新的一段");
        t.touch("a", 1000);
        assert_eq!(t.due("a", 1000 + IDLE_MS - 1), None);
        t.touch("a", 1000 + IDLE_MS - 1);
        // 一直改，沒有停 5 分鐘，但超過 30 分鐘也要切
        let mut now = 1000 + IDLE_MS - 1;
        while now - 1000 < SESSION_MS {
            assert_eq!(t.due("a", now), None);
            t.touch("a", now);
            now += 60_000;
        }
        assert_eq!(t.due("a", now), Some(Some(now - 60_000)));
        t.touch("a", now);
        assert_eq!(t.due("a", now + 1), None, "新的一段從現在開始");
        assert_eq!(t.due("a", now + IDLE_MS), Some(Some(now)), "停了 5 分鐘");
        assert_eq!(t.due("b", now), Some(None), "每份文件分開算");
    }

    #[test]
    fn prune_keeps_recent_and_thins_old() {
        let now = 1000 * DAY;
        let mut vs = vec![
            meta("recent1", now - HOUR, VersionKind::Auto),
            meta("recent2", now - 2 * HOUR, VersionKind::Auto),
            // 三天前同一個小時裡的兩個：留新的
            meta("h-old", now - 3 * DAY + 10, VersionKind::Auto),
            meta("h-new", now - 3 * DAY + 20, VersionKind::Restore),
            // 30 天前同一天：留新的
            meta("d-old", (now / DAY - 30) * DAY + 1, VersionKind::Auto),
            meta("d-new", (now / DAY - 30) * DAY + 2, VersionKind::Auto),
            // 手動存的不管多舊都留著
            meta("manual", now - 400 * DAY, VersionKind::Manual),
            meta("manual2", now - 400 * DAY + 1, VersionKind::Manual),
            // 取了名字的自動版本也留著
            VersionMeta { name: Some("定稿".into()), ..meta("named", (now / DAY - 30) * DAY + 3, VersionKind::Auto) },
        ];
        let mut del = prune_plan(&vs, now);
        del.sort();
        assert_eq!(del, vec!["d-old", "h-old"], "named 不佔那一天的名額");
        // 上限：最多留 MAX_AUTO_VERSIONS 個自動的（一天內的也算）
        vs.clear();
        for i in 0..(MAX_AUTO_VERSIONS + 5) {
            vs.push(meta(&format!("v{i:04}"), now - i as i64 * 1000, VersionKind::Auto));
        }
        vs.push(meta("m", now - 10, VersionKind::Manual));
        let del = prune_plan(&vs, now);
        assert_eq!(del.len(), 5);
        assert!(del.iter().all(|id| id.as_str() >= "v0300"), "刪最舊的");
    }

    #[test]
    fn clean_names() {
        assert_eq!(clean_name(Some("  定稿  ")), Some("定稿".into()));
        assert_eq!(clean_name(Some("   ")), None);
        assert_eq!(clean_name(None), None);
        assert_eq!(clean_name(Some(&"字".repeat(300))).unwrap().chars().count(), 200);
    }

    #[test]
    fn version_ids_sort_by_time() {
        let a = Version::new("n1", 5, VersionKind::Auto, None, "abc".into());
        let b = Version::new("n1", 1_700_000_000_000, VersionKind::Auto, None, "中文".into());
        assert!(a.meta.id < b.meta.id);
        assert_eq!(b.meta.size, 2);
    }

    mod workspace {
        use std::sync::atomic::{AtomicI64, Ordering};
        use std::sync::Arc;

        use yrs::{Text, Transact};

        use super::super::*;
        use crate::schema::new_doc;
        use crate::{MemoryStore, NullStore, Workspace};

        /// 一個可以自己撥的時鐘，和一份 UI 端的文件（用來產生 update）。
        struct Env {
            ws: Workspace,
            now: Arc<AtomicI64>,
            ui: yrs::Doc,
        }

        impl Env {
            fn new(store: Box<dyn crate::Store>) -> Self {
                let now = Arc::new(AtomicI64::new(1_000_000));
                let mut ws = Workspace::open(store);
                let c = now.clone();
                ws.enable_history(Box::new(move || c.load(Ordering::SeqCst)));
                Self { ws, now, ui: new_doc() }
            }
            fn at(&mut self, ms: i64) -> &mut Self {
                self.now.store(ms, Ordering::SeqCst);
                self
            }
            /// 在 UI 端把正文換成 `text`，送給 Workspace。
            fn set(&mut self, text: &str) {
                let body = self.ui.get_or_insert_text(NOTE_BODY);
                let mut txn = self.ui.transact_mut();
                let len = body.len(&txn);
                body.remove_range(&mut txn, 0, len);
                body.insert(&mut txn, 0, text);
                let u = txn.encode_update_v1();
                drop(txn);
                self.ws.apply_update("n1", &u).unwrap();
            }
            fn texts(&self) -> Vec<String> {
                self.ws.list_versions("n1").unwrap().iter().map(|m| self.ws.get_version(&m.id).unwrap().unwrap().text).collect()
            }
        }

        #[test]
        fn saves_state_before_each_editing_session() {
            let mut e = Env::new(Box::new(MemoryStore::new()));
            e.at(1_000_000).set("a"); // 第一次：之前是空的，不存
            e.at(1_000_000 + 60_000).set("ab"); // 同一段
            assert!(e.texts().is_empty());
            let t2 = 1_000_000 + 60_000 + IDLE_MS;
            e.at(t2).set("abc"); // 停了 5 分鐘：存「ab」，時間是上次修改的時間
            assert_eq!(e.texts(), vec!["ab"]);
            assert_eq!(e.ws.list_versions("n1").unwrap()[0].time, 1_060_000);
            e.at(t2 + 1000).set("abcd");
            e.at(t2 + 1000 + IDLE_MS).set("x");
            assert_eq!(e.texts(), vec!["abcd", "ab"], "新的在前");
        }

        #[test]
        fn skips_duplicates_and_non_body_changes() {
            let mut e = Env::new(Box::new(MemoryStore::new()));
            e.at(0).set("same");
            e.at(IDLE_MS).set("other");
            e.at(2 * IDLE_MS).set("same"); // 存「other」
            e.at(3 * IDLE_MS).set("other"); // 存「same」
            e.at(4 * IDLE_MS).set("other"); // 內容沒變：不算
            assert_eq!(e.texts(), vec!["same", "other", "same"]);
            // 手動存：一樣的內容也存；還原前存：一樣的不存
            let m = e.ws.save_version("n1", VersionKind::Manual, Some(" 定稿 ")).unwrap().unwrap();
            assert_eq!((m.kind, m.name.as_deref()), (VersionKind::Manual, Some("定稿")));
            assert!(e.ws.save_version("n1", VersionKind::Restore, None).unwrap().is_none());
            assert!(e.ws.save_version("workspace", VersionKind::Manual, None).unwrap().is_none(), "不是筆記");
            assert!(e.ws.rename_version(&m.id, Some("最終版")).unwrap());
            assert_eq!(e.ws.get_version(&m.id).unwrap().unwrap().meta.name.as_deref(), Some("最終版"));
            e.ws.delete_version(&m.id).unwrap();
            assert_eq!(e.ws.list_versions("n1").unwrap().len(), 3);
        }

        #[test]
        fn quiet_updates_only_record_activity() {
            let mut e = Env::new(Box::new(MemoryStore::new()));
            e.at(0).set("hello");
            // 別的分頁送來的修改：不存，但算這份文件剛改過
            let body = e.ui.get_or_insert_text(NOTE_BODY);
            let mut txn = e.ui.transact_mut();
            body.insert(&mut txn, 5, "!");
            let u = txn.encode_update_v1();
            drop(txn);
            e.at(IDLE_MS * 2);
            e.ws.apply_update_quiet("n1", &u).unwrap();
            e.at(IDLE_MS * 2 + 1000).set("hello!?");
            assert!(e.texts().is_empty());
        }

        #[test]
        fn web_uses_outbox() {
            let mut e = Env::new(Box::new(NullStore));
            e.at(0).set("a");
            e.at(IDLE_MS).set("b");
            let out = e.ws.take_new_versions();
            assert_eq!(out.iter().map(|v| v.text.as_str()).collect::<Vec<_>>(), vec!["a"]);
            assert!(e.ws.take_new_versions().is_empty());
            assert!(e.ws.list_versions("n1").unwrap().is_empty());
            let m = e.ws.save_version("n1", VersionKind::Manual, None).unwrap().unwrap();
            assert_eq!(e.ws.take_new_versions()[0].meta, m);
        }

        #[test]
        fn old_versions_keep_their_blobs() {
            use crate::schema::{insert_node, NodeInfo, NodeKind, NODES, WORKSPACE_DOC};
            let mut e = Env::new(Box::new(MemoryStore::new()));
            let doc = new_doc();
            let m = doc.get_or_insert_map(NODES);
            let mut txn = doc.transact_mut();
            let n = NodeInfo { id: "n1".into(), kind: NodeKind::Note, title: "n".into(), parent: String::new(), order: "a".into(), trashed: false };
            insert_node(&mut txn, &m, &n);
            let u = txn.encode_update_v1();
            drop(txn);
            e.ws.apply_update(WORKSPACE_DOC, &u).unwrap();
            let blob = crate::blob::blob_id(b"img");
            e.at(0).set(&format!("![](blob:{blob})"));
            e.at(IDLE_MS).set("圖片拿掉了");
            assert!(e.ws.referenced_blobs().unwrap().unwrap().contains(&blob));
        }
    }
}
