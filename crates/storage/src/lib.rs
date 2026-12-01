//! SQLite 實作的 [`sd_core::Store`]（桌面版使用）。

use std::collections::HashMap;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use sd_core::history::{Version, VersionKind, VersionMeta};
use sd_core::{Error, Result, Store};

pub mod sealed;
pub use sealed::SqliteSealedStore;

pub struct SqliteStore {
    conn: Connection,
}

fn err(e: rusqlite::Error) -> Error {
    Error::Store(e.to_string())
}

// auto_vacuum 只對新的資料庫有效（要在建立第一個資料表之前設定）；舊的資料庫刪掉 blob 後空間留著給之後的資料用。
const SCHEMA: &str = r#"
PRAGMA auto_vacuum = INCREMENTAL;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS snapshots (doc_id TEXT PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS updates (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL,
  data BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS updates_doc ON updates (doc_id, seq);
CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS blob_orphans (id TEXT PRIMARY KEY, since INTEGER NOT NULL);
-- 每份文件的修改計數（寫 update 或快照時加一）：搜尋索引用來判斷哪些文件在上次存索引之後改過
CREATE TABLE IF NOT EXISTS doc_revs (doc_id TEXT PRIMARY KEY, rev INTEGER NOT NULL);
-- 上次存下來的搜尋索引（只有一列）
CREATE TABLE IF NOT EXISTS search_index (id INTEGER PRIMARY KEY CHECK (id = 1), data BLOB NOT NULL);
-- 版本歷史（這台裝置自己存的，見 sd_core::history）；舊的資料庫打開時自動加上
CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  doc_id TEXT NOT NULL,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  name TEXT,
  size INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS versions_doc ON versions (doc_id, time);
"#;

fn kind_str(k: VersionKind) -> &'static str {
    match k {
        VersionKind::Auto => "auto",
        VersionKind::Manual => "manual",
        VersionKind::Restore => "restore",
    }
}

fn kind_parse(s: &str) -> VersionKind {
    match s {
        "manual" => VersionKind::Manual,
        "restore" => VersionKind::Restore,
        _ => VersionKind::Auto,
    }
}

fn version_meta(r: &rusqlite::Row<'_>) -> rusqlite::Result<VersionMeta> {
    Ok(VersionMeta {
        id: r.get(0)?,
        doc_id: r.get(1)?,
        time: r.get(2)?,
        kind: kind_parse(&r.get::<_, String>(3)?),
        name: r.get(4)?,
        size: r.get::<_, i64>(5)? as u32,
    })
}

const BUMP_REV: &str = "INSERT INTO doc_revs (doc_id, rev) VALUES (?1, 1) ON CONFLICT(doc_id) DO UPDATE SET rev = rev + 1";

/// 資料庫格式版本；之後要改格式時用來做遷移。
pub const FORMAT_VERSION: &str = "1";

impl SqliteStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::init(Connection::open(path).map_err(err)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory().map_err(err)?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.execute_batch(SCHEMA).map_err(err)?;
        let version: Option<String> = conn
            .query_row("SELECT value FROM meta WHERE key = 'format'", [], |r| r.get(0))
            .optional()
            .map_err(err)?;
        match version.as_deref() {
            None => {
                conn.execute("INSERT INTO meta (key, value) VALUES ('format', ?1)", [FORMAT_VERSION])
                    .map_err(err)?;
            }
            Some(FORMAT_VERSION) => {}
            Some(v) => return Err(Error::Store(format!("不支援的資料格式版本：{v}"))),
        }
        Ok(Self { conn })
    }
}

impl Store for SqliteStore {
    fn load_doc(&self, doc_id: &str) -> Result<Vec<Vec<u8>>> {
        let mut out = Vec::new();
        let snap: Option<Vec<u8>> = self
            .conn
            .query_row("SELECT data FROM snapshots WHERE doc_id = ?1", [doc_id], |r| r.get(0))
            .optional()
            .map_err(err)?;
        out.extend(snap);
        let mut stmt = self
            .conn
            .prepare_cached("SELECT data FROM updates WHERE doc_id = ?1 ORDER BY seq")
            .map_err(err)?;
        let rows = stmt.query_map([doc_id], |r| r.get::<_, Vec<u8>>(0)).map_err(err)?;
        for r in rows {
            out.push(r.map_err(err)?);
        }
        Ok(out)
    }

    fn append_update(&mut self, doc_id: &str, update: &[u8]) -> Result<u64> {
        // update 和修改計數要一起寫進去：只寫了 update 的話，下次開啟時搜尋索引不知道這份文件改過
        let tx = self.conn.transaction().map_err(err)?;
        tx.prepare_cached("INSERT INTO updates (doc_id, data) VALUES (?1, ?2)")
            .map_err(err)?
            .execute(params![doc_id, update])
            .map_err(err)?;
        tx.prepare_cached(BUMP_REV).map_err(err)?.execute([doc_id]).map_err(err)?;
        let n: i64 = tx
            .prepare_cached("SELECT COUNT(*) FROM updates WHERE doc_id = ?1")
            .map_err(err)?
            .query_row([doc_id], |r| r.get(0))
            .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(n as u64)
    }

    fn write_snapshot(&mut self, doc_id: &str, state: &[u8]) -> Result<()> {
        let tx = self.conn.transaction().map_err(err)?;
        tx.execute(
            "INSERT INTO snapshots (doc_id, data) VALUES (?1, ?2)
             ON CONFLICT(doc_id) DO UPDATE SET data = excluded.data",
            params![doc_id, state],
        )
        .map_err(err)?;
        tx.execute("DELETE FROM updates WHERE doc_id = ?1", [doc_id]).map_err(err)?;
        tx.execute(BUMP_REV, [doc_id]).map_err(err)?;
        tx.commit().map_err(err)
    }

    fn list_docs(&self) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT doc_id FROM snapshots UNION SELECT DISTINCT doc_id FROM updates ORDER BY 1")
            .map_err(err)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)?;
        rows.collect::<std::result::Result<_, _>>().map_err(err)
    }

    fn put_blob(&mut self, id: &str, mime: &str, data: &[u8]) -> Result<()> {
        self.conn
            .execute("INSERT OR IGNORE INTO blobs (id, mime, data) VALUES (?1, ?2, ?3)", params![id, mime, data])
            .map_err(err)?;
        Ok(())
    }

    fn get_blob(&self, id: &str) -> Result<Option<(String, Vec<u8>)>> {
        self.conn
            .query_row("SELECT mime, data FROM blobs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(err)
    }

    fn has_blob(&self, id: &str) -> Result<bool> {
        let n: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM blobs WHERE id = ?1", [id], |r| r.get(0))
            .map_err(err)?;
        Ok(n > 0)
    }

    fn list_blobs(&self) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare("SELECT id FROM blobs ORDER BY id").map_err(err)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)?;
        rows.collect::<std::result::Result<_, _>>().map_err(err)
    }

    fn delete_blob(&mut self, id: &str) -> Result<u64> {
        let tx = self.conn.transaction().map_err(err)?;
        let size: Option<i64> = tx.query_row("SELECT length(data) FROM blobs WHERE id = ?1", [id], |r| r.get(0)).optional().map_err(err)?;
        tx.execute("DELETE FROM blobs WHERE id = ?1", [id]).map_err(err)?;
        tx.execute("DELETE FROM blob_orphans WHERE id = ?1", [id]).map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(size.unwrap_or(0) as u64)
    }

    fn blob_orphans(&self) -> Result<Vec<(String, i64)>> {
        let mut stmt = self.conn.prepare("SELECT id, since FROM blob_orphans ORDER BY id").map_err(err)?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?;
        rows.collect::<std::result::Result<_, _>>().map_err(err)
    }

    fn set_blob_orphan(&mut self, id: &str, since: Option<i64>) -> Result<()> {
        match since {
            Some(t) => self.conn.execute(
                "INSERT INTO blob_orphans (id, since) VALUES (?1, ?2) ON CONFLICT(id) DO UPDATE SET since = excluded.since",
                params![id, t],
            ),
            None => self.conn.execute("DELETE FROM blob_orphans WHERE id = ?1", [id]),
        }
        .map_err(err)?;
        Ok(())
    }

    fn reclaim(&mut self) -> Result<()> {
        // auto_vacuum = INCREMENTAL 的資料庫才有作用；其他的什麼都不做。
        // incremental_vacuum 每 step 一次只還一頁，要一直 step 到結束（execute_batch 只 step 一次）
        let mut stmt = self.conn.prepare("PRAGMA incremental_vacuum").map_err(err)?;
        let mut rows = stmt.query([]).map_err(err)?;
        while rows.next().map_err(err)?.is_some() {}
        Ok(())
    }

    fn doc_revisions(&self) -> Result<Option<HashMap<String, u64>>> {
        let mut stmt = self.conn.prepare("SELECT doc_id, rev FROM doc_revs").map_err(err)?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? as u64))).map_err(err)?;
        Ok(Some(rows.collect::<std::result::Result<_, _>>().map_err(err)?))
    }

    fn load_search_index(&self) -> Result<Option<Vec<u8>>> {
        self.conn.query_row("SELECT data FROM search_index WHERE id = 1", [], |r| r.get(0)).optional().map_err(err)
    }

    fn save_search_index(&mut self, data: &[u8]) -> Result<()> {
        self.conn
            .execute("INSERT INTO search_index (id, data) VALUES (1, ?1) ON CONFLICT(id) DO UPDATE SET data = excluded.data", [data])
            .map_err(err)?;
        Ok(())
    }

    fn supports_versions(&self) -> bool {
        true
    }

    fn add_version(&mut self, v: &Version) -> Result<()> {
        let m = &v.meta;
        self.conn
            .prepare_cached("INSERT OR REPLACE INTO versions (id, doc_id, time, kind, name, size, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
            .map_err(err)?
            .execute(params![m.id, m.doc_id, m.time, kind_str(m.kind), m.name, m.size, v.text])
            .map_err(err)?;
        Ok(())
    }

    fn list_versions(&self, doc_id: &str) -> Result<Vec<VersionMeta>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT id, doc_id, time, kind, name, size FROM versions WHERE doc_id = ?1 ORDER BY time DESC, id DESC")
            .map_err(err)?;
        let rows = stmt.query_map([doc_id], version_meta).map_err(err)?;
        rows.collect::<std::result::Result<_, _>>().map_err(err)
    }

    fn get_version(&self, id: &str) -> Result<Option<Version>> {
        self.conn
            .query_row("SELECT id, doc_id, time, kind, name, size, text FROM versions WHERE id = ?1", [id], |r| {
                Ok(Version { meta: version_meta(r)?, text: r.get(6)? })
            })
            .optional()
            .map_err(err)
    }

    fn set_version_name(&mut self, id: &str, name: Option<&str>) -> Result<bool> {
        let n = self.conn.execute("UPDATE versions SET name = ?2 WHERE id = ?1", params![id, name]).map_err(err)?;
        Ok(n > 0)
    }

    fn delete_versions(&mut self, ids: &[String]) -> Result<()> {
        let tx = self.conn.transaction().map_err(err)?;
        for id in ids {
            tx.prepare_cached("DELETE FROM versions WHERE id = ?1").map_err(err)?.execute([id]).map_err(err)?;
        }
        tx.commit().map_err(err)
    }

    fn version_texts(&self) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare("SELECT text FROM versions").map_err(err)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)?;
        rows.collect::<std::result::Result<_, _>>().map_err(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_updates_and_snapshot() {
        let dir = std::env::temp_dir().join(format!("sd-storage-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ws.sqlite");
        {
            let mut s = SqliteStore::open(&path).unwrap();
            assert_eq!(s.append_update("a", b"1").unwrap(), 1);
            assert_eq!(s.append_update("a", b"2").unwrap(), 2);
            s.append_update("b", b"x").unwrap();
            s.put_blob("id1", "image/png", b"png").unwrap();
        }
        {
            let mut s = SqliteStore::open(&path).unwrap();
            assert_eq!(s.load_doc("a").unwrap(), vec![b"1".to_vec(), b"2".to_vec()]);
            s.write_snapshot("a", b"S").unwrap();
            s.append_update("a", b"3").unwrap();
            assert_eq!(s.load_doc("a").unwrap(), vec![b"S".to_vec(), b"3".to_vec()]);
            assert_eq!(s.list_docs().unwrap(), vec!["a".to_string(), "b".to_string()]);
            assert_eq!(s.get_blob("id1").unwrap().unwrap(), ("image/png".into(), b"png".to_vec()));
            assert!(s.has_blob("id1").unwrap());
            assert!(!s.has_blob("nope").unwrap());
        }
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn orphans_and_delete_reclaim_space() {
        let dir = tempfile_dir("gc");
        let path = dir.join("ws.sqlite");
        let mut s = SqliteStore::open(&path).unwrap();
        let big = vec![7u8; 4 * 1024 * 1024];
        s.put_blob("big", "application/octet-stream", &big).unwrap();
        s.put_blob("small", "image/png", b"png").unwrap();
        s.set_blob_orphan("big", Some(5)).unwrap();
        s.set_blob_orphan("small", Some(1)).unwrap();
        s.set_blob_orphan("small", None).unwrap();
        assert_eq!(s.blob_orphans().unwrap(), vec![("big".to_string(), 5)]);
        s.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        let before = std::fs::metadata(&path).unwrap().len();
        let av: i64 = s.conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0)).unwrap();
        assert_eq!(av, 2, "新的資料庫是 INCREMENTAL");
        assert_eq!(s.delete_blob("big").unwrap(), big.len() as u64);
        assert_eq!(s.delete_blob("big").unwrap(), 0);
        assert!(s.blob_orphans().unwrap().is_empty());
        s.reclaim().unwrap();
        s.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        let after = std::fs::metadata(&path).unwrap().len();
        assert!(after + 3 * 1024 * 1024 < before, "新的資料庫刪掉之後檔案會變小：{before} → {after}");
        assert_eq!(s.list_blobs().unwrap(), vec!["small".to_string()]);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn revisions_and_search_index() {
        let dir = tempfile_dir("revs");
        let path = dir.join("ws.sqlite");
        {
            let mut s = SqliteStore::open(&path).unwrap();
            assert!(s.doc_revisions().unwrap().unwrap().is_empty());
            assert_eq!(s.load_search_index().unwrap(), None);
            s.append_update("a", b"1").unwrap();
            s.append_update("a", b"2").unwrap();
            s.append_update("b", b"x").unwrap();
            s.save_search_index(b"idx1").unwrap();
            s.save_search_index(b"idx2").unwrap();
        }
        let mut s = SqliteStore::open(&path).unwrap();
        let revs = s.doc_revisions().unwrap().unwrap();
        assert_eq!((revs["a"], revs["b"]), (2, 1));
        s.write_snapshot("a", b"S").unwrap();
        assert_eq!(s.doc_revisions().unwrap().unwrap()["a"], 3, "寫快照也算改過");
        assert_eq!(s.load_search_index().unwrap().as_deref(), Some(&b"idx2"[..]));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn versions_roundtrip() {
        let dir = tempfile_dir("versions");
        let path = dir.join("ws.sqlite");
        let a = Version::new("n1", 10, VersionKind::Auto, None, "第一版".into());
        let b = Version::new("n1", 20, VersionKind::Manual, Some("定稿".into()), "第二版 ![](blob:x)".into());
        let c = Version::new("n2", 15, VersionKind::Restore, None, "別篇".into());
        {
            let mut s = SqliteStore::open(&path).unwrap();
            assert!(s.supports_versions());
            for v in [&a, &b, &c] {
                s.add_version(v).unwrap();
            }
        }
        let mut s = SqliteStore::open(&path).unwrap();
        assert_eq!(s.list_versions("n1").unwrap(), vec![b.meta.clone(), a.meta.clone()], "新的在前");
        assert_eq!(s.get_version(&c.meta.id).unwrap(), Some(c.clone()));
        assert!(s.set_version_name(&a.meta.id, Some("早期")).unwrap());
        assert!(!s.set_version_name("nope", None).unwrap());
        assert_eq!(s.get_version(&a.meta.id).unwrap().unwrap().meta.name.as_deref(), Some("早期"));
        let mut texts = s.version_texts().unwrap();
        texts.sort();
        assert_eq!(texts.len(), 3);
        s.delete_versions(&[a.meta.id.clone(), c.meta.id.clone()]).unwrap();
        assert_eq!(s.list_versions("n1").unwrap(), vec![b.meta.clone()]);
        assert!(s.list_versions("n2").unwrap().is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    fn tempfile_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("sd-storage-{name}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
