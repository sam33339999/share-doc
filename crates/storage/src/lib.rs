//! SQLite 實作的 [`sd_core::Store`]（桌面版使用）。

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use sd_core::{Error, Result, Store};

pub struct SqliteStore {
    conn: Connection,
}

fn err(e: rusqlite::Error) -> Error {
    Error::Store(e.to_string())
}

const SCHEMA: &str = r#"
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
"#;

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
        self.conn
            .prepare_cached("INSERT INTO updates (doc_id, data) VALUES (?1, ?2)")
            .map_err(err)?
            .execute(params![doc_id, update])
            .map_err(err)?;
        let n: i64 = self
            .conn
            .prepare_cached("SELECT COUNT(*) FROM updates WHERE doc_id = ?1")
            .map_err(err)?
            .query_row([doc_id], |r| r.get(0))
            .map_err(err)?;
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
}
