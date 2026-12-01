//! 整個工作區（room）的備份和搬家：一個 SQLite 檔。
//!
//! - 內容：room 的資料庫原封不動（明文的 `<room>.db`：快照、update、圖片；E2EE 的 `<room>.e2ee.db`：密文紀錄、快照、加密的圖片），
//!   用 `VACUUM INTO` 複製（Relay 開著也是一致的快照），再加一張 `relay_backup` 表放工作區的資料（[`BackupMeta`]）：
//!   名稱、成員和單篇分享（用 email）、E2EE 的金鑰資訊（公鑰、私鑰備份、包好的金鑰、收件匣、權限索引）。
//! - 還原到（另一台）Relay：匯入的人是擁有者；其他成員和訪客依 email 對到這台 Relay 上已經有的帳號，沒有的略過（回報）。
//!   E2EE：這台 Relay 上還沒有帳號金鑰的人，帶入原本的公鑰和私鑰備份（恢復碼一樣能用）；已經有別把金鑰的人，
//!   包給舊公鑰的工作區金鑰用不到，要等成員的 App 上線補包。
//! - 分享連結、邀請、token 不帶過去（是那台 Relay 的東西）。
//!
//! 擁有者用 `GET /api/rooms/{room}/backup` 下載、任何登入的人用 `POST /api/rooms/import` 匯入成新的工作區；
//! 管理員也可以在伺服器上用 `sd-relay backup` / `sd-relay restore`。

use std::path::{Path, PathBuf};

use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::auth::{db_err, now_ms, Accounts, AuthError, Change, Role, User, R};
use crate::Relay;

pub const BACKUP_FORMAT: &str = "share-doc-relay-backup/1";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BackupMeta {
    pub format: String,
    /// 產生備份的 Relay 版本。
    pub version: String,
    /// 原本的 room ID。
    pub room: String,
    pub name: String,
    pub created: i64,
    /// 0 = 明文。
    pub generation: u32,
    #[serde(default)]
    pub inbox: Option<(u32, String)>,
    #[serde(default)]
    pub members: Vec<MemberOut>,
    #[serde(default)]
    pub grants: Vec<GrantOut>,
    #[serde(default)]
    pub user_keys: Vec<UserKeyOut>,
    #[serde(default)]
    pub room_keys: Vec<RoomKeyOut>,
    #[serde(default)]
    pub guest_keys: Vec<GuestKeyOut>,
    #[serde(default)]
    pub index: Vec<(String, String, String, Option<String>)>,
    /// E2EE：寫過紀錄、可能要驗證簽章的人（原本的使用者 ID、email、公鑰）。還原時依 email 換成新的 ID。
    #[serde(default)]
    pub signers: Vec<SignerOut>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignerOut {
    pub id: String,
    pub email: Option<String>,
    pub public: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemberOut {
    pub email: String,
    pub role: Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrantOut {
    pub email: String,
    pub doc: String,
    pub role: Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserKeyOut {
    pub email: String,
    pub public: String,
    pub backup: Option<String>,
    pub current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoomKeyOut {
    pub generation: u32,
    pub email: String,
    pub public: String,
    pub wrapped: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GuestKeyOut {
    pub email: String,
    pub public: String,
    pub item: String,
    pub wrapped: String,
}

/// 還原的結果。
#[derive(Debug, Clone, Serialize)]
pub struct RestoreReport {
    pub room: String,
    pub name: String,
    /// 依 email 對到的成員和訪客。
    pub members: usize,
    /// 這台 Relay 上沒有帳號、沒帶過去的 email。
    pub skipped: Vec<String>,
}

fn b64(b: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(b)
}

fn unb64(s: &str) -> R<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(s).map_err(|_| AuthError::new("bad-backup", "備份裡的金鑰格式不對"))
}

fn fail(code: &'static str, message: impl Into<String>) -> AuthError {
    AuthError::new(code, message)
}

fn io(e: impl std::fmt::Display) -> AuthError {
    fail("internal", e.to_string())
}

impl Accounts {
    /// 工作區的資料（備份用）。
    pub(crate) fn export_room(&self, room: &str) -> R<BackupMeta> {
        let conn = self.db();
        let (name, created, generation, inbox_gen, inbox_pub): (String, i64, u32, u32, Option<Vec<u8>>) = conn
            .query_row("SELECT name, created, generation, inbox_generation, inbox_public FROM rooms WHERE id = ?1", [room], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .optional()
            .map_err(db_err)?
            .ok_or_else(|| fail("not-found", "沒有這個工作區"))?;
        let q = |sql: &str| -> R<Vec<Vec<rusqlite::types::Value>>> {
            let mut st = conn.prepare(sql).map_err(db_err)?;
            let n = st.column_count();
            let rows = st
                .query_map([room], |r| (0..n).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect::<Result<Vec<_>, _>>())
                .map_err(db_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(db_err)?;
            Ok(rows)
        };
        use rusqlite::types::Value as V;
        let text = |v: &V| match v {
            V::Text(s) => s.clone(),
            _ => String::new(),
        };
        let blob = |v: &V| match v {
            V::Blob(b) => b64(b),
            _ => String::new(),
        };
        let int = |v: &V| match v {
            V::Integer(i) => *i,
            _ => 0,
        };
        let members = q("SELECT u.email, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.room = ?1")?
            .iter()
            .filter_map(|r| Role::parse(&text(&r[1])).map(|role| MemberOut { email: text(&r[0]), role }))
            .collect();
        let grants = q("SELECT u.email, g.doc, g.role FROM grants g JOIN users u ON u.id = g.user_id WHERE g.room = ?1")?
            .iter()
            .filter_map(|r| Role::parse(&text(&r[2])).map(|role| GrantOut { email: text(&r[0]), doc: text(&r[1]), role }))
            .collect();
        let user_keys = q(
            "SELECT u.email, uk.public, uk.backup, uk.current FROM user_keys uk JOIN users u ON u.id = uk.user_id
             WHERE uk.label = 'account' AND uk.user_id IN (SELECT user_id FROM members WHERE room = ?1 UNION SELECT user_id FROM grants WHERE room = ?1)",
        )?
        .iter()
        .map(|r| UserKeyOut { email: text(&r[0]), public: blob(&r[1]), backup: matches!(r[2], V::Blob(_)).then(|| blob(&r[2])), current: int(&r[3]) != 0 })
        .collect();
        let room_keys = q("SELECT rk.generation, u.email, rk.public, rk.wrapped FROM room_keys rk JOIN users u ON u.id = rk.user_id WHERE rk.room = ?1")?
            .iter()
            .map(|r| RoomKeyOut { generation: int(&r[0]) as u32, email: text(&r[1]), public: blob(&r[2]), wrapped: blob(&r[3]) })
            .collect();
        let guest_keys = q("SELECT u.email, gk.public, gk.item, gk.wrapped FROM guest_keys gk JOIN users u ON u.id = gk.user_id WHERE gk.room = ?1")?
            .iter()
            .map(|r| GuestKeyOut { email: text(&r[0]), public: blob(&r[1]), item: text(&r[2]), wrapped: blob(&r[3]) })
            .collect();
        let mut st = conn
            .prepare(
                "SELECT uk.user_id, u.email, uk.public FROM user_keys uk JOIN users u ON u.id = uk.user_id
                 WHERE uk.user_id IN (SELECT user_id FROM members WHERE room = ?1 UNION SELECT user_id FROM room_keys WHERE room = ?1
                                      UNION SELECT user_id FROM grants WHERE room = ?1 UNION SELECT user_id FROM guest_keys WHERE room = ?1)
                 UNION SELECT user_id, NULL, public FROM extra_signers WHERE room = ?1",
            )
            .map_err(db_err)?;
        let signers = st
            .query_map([room], |r| Ok(SignerOut { id: r.get(0)?, email: r.get(1)?, public: b64(&r.get::<_, Vec<u8>>(2)?) }))
            .map_err(db_err)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(db_err)?;
        drop(st);
        drop(conn);
        Ok(BackupMeta {
            signers,
            format: BACKUP_FORMAT.into(),
            version: env!("CARGO_PKG_VERSION").into(),
            room: room.into(),
            name,
            created,
            generation,
            inbox: inbox_pub.map(|p| (inbox_gen, b64(&p))),
            members,
            grants,
            user_keys,
            room_keys,
            guest_keys,
            index: self.index(room)?,
        })
    }

    /// 還原工作區的資料：`owner` 是擁有者，其他人依 email 對應。room 不能已經存在。
    /// 也回傳簽章作者的 ID 對應（原本的 → 這台的；對不到的不在裡面，記成歷史的簽章者）。
    pub(crate) fn import_room(&self, room: &str, owner: &User, meta: &BackupMeta) -> R<(RestoreReport, std::collections::HashMap<String, String>)> {
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        if tx.query_row("SELECT 1 FROM rooms WHERE id = ?1", [room], |_| Ok(())).optional().map_err(db_err)?.is_some() {
            return Err(fail("room-exists", "這台 Relay 上已經有同一個 ID 的工作區"));
        }
        let inbox = meta.inbox.as_ref().map(|(g, p)| Ok::<_, AuthError>((*g, unb64(p)?))).transpose()?;
        tx.execute(
            "INSERT INTO rooms (id, name, created, generation, rotate, inbox_generation, inbox_public) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6)",
            params![room, meta.name, now_ms(), meta.generation, inbox.as_ref().map_or(0, |i| i.0), inbox.map(|i| i.1)],
        )
        .map_err(db_err)?;
        let user_of = |email: &str| -> R<Option<String>> {
            tx.query_row("SELECT id FROM users WHERE email = ?1", [email.trim().to_lowercase()], |r| r.get(0)).optional().map_err(db_err)
        };
        let mut skipped = std::collections::BTreeSet::new();
        let mut mapped = std::collections::BTreeSet::new();
        tx.execute("INSERT INTO members (room, user_id, role) VALUES (?1, ?2, 'owner')", params![room, owner.id]).map_err(db_err)?;
        mapped.insert(owner.id.clone());
        for m in &meta.members {
            match user_of(&m.email)? {
                Some(id) if id == owner.id => {}
                Some(id) => {
                    tx.execute("INSERT OR IGNORE INTO members (room, user_id, role) VALUES (?1, ?2, ?3)", params![room, id, m.role.as_str()]).map_err(db_err)?;
                    mapped.insert(id);
                }
                None => {
                    skipped.insert(m.email.clone());
                }
            }
        }
        for g in &meta.grants {
            match user_of(&g.email)? {
                Some(id) => {
                    tx.execute(
                        "INSERT OR IGNORE INTO grants (room, doc, user_id, role, created_by, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![room, g.doc, id, g.role.as_str(), owner.id, now_ms()],
                    )
                    .map_err(db_err)?;
                    mapped.insert(id);
                }
                None => {
                    skipped.insert(g.email.clone());
                }
            }
        }
        // E2EE 的金鑰：這台 Relay 上還沒有帳號金鑰的人，帶入原本的；包好的金鑰只留公鑰對得上的
        for k in &meta.user_keys {
            let Some(id) = user_of(&k.email)? else { continue };
            let has: bool = tx.query_row("SELECT 1 FROM user_keys WHERE user_id = ?1 AND label = 'account'", [&id], |_| Ok(())).optional().map_err(db_err)?.is_some();
            let public = unb64(&k.public)?;
            let known: bool = tx.query_row("SELECT 1 FROM user_keys WHERE user_id = ?1 AND public = ?2", params![id, public], |_| Ok(())).optional().map_err(db_err)?.is_some();
            if (!has || !k.current) && !known {
                let backup = k.backup.as_deref().map(unb64).transpose()?;
                tx.execute(
                    "INSERT INTO user_keys (user_id, public, label, backup, current, created) VALUES (?1, ?2, 'account', ?3, ?4, ?5)",
                    params![id, public, backup, k.current && !has, now_ms()],
                )
                .map_err(db_err)?;
            }
        }
        for k in &meta.room_keys {
            let Some(id) = user_of(&k.email)? else { continue };
            tx.execute(
                "INSERT OR IGNORE INTO room_keys (room, generation, public, user_id, wrapped)
                 SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM user_keys WHERE user_id = ?4 AND public = ?3)",
                params![room, k.generation, unb64(&k.public)?, id, unb64(&k.wrapped)?],
            )
            .map_err(db_err)?;
        }
        for k in &meta.guest_keys {
            let Some(id) = user_of(&k.email)? else { continue };
            tx.execute(
                "INSERT OR IGNORE INTO guest_keys (room, user_id, public, item, wrapped)
                 SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM user_keys WHERE user_id = ?2 AND public = ?3)",
                params![room, id, unb64(&k.public)?, k.item, unb64(&k.wrapped)?],
            )
            .map_err(db_err)?;
        }
        let mut authors = std::collections::HashMap::new();
        for sg in &meta.signers {
            match sg.email.as_deref().map(&user_of).transpose()?.flatten() {
                Some(id) => {
                    authors.insert(sg.id.clone(), id);
                }
                None => {
                    tx.execute("INSERT OR IGNORE INTO extra_signers (room, user_id, public) VALUES (?1, ?2, ?3)", params![room, sg.id, unb64(&sg.public)?])
                        .map_err(db_err)?;
                }
            }
        }
        for (doc, parent, kind, m) in &meta.index {
            tx.execute(
                "INSERT OR IGNORE INTO e2ee_index (room, doc, parent, kind, meta) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![room, doc, parent, kind, m.as_deref().map(unb64).transpose()?],
            )
            .map_err(db_err)?;
        }
        tx.commit().map_err(db_err)?;
        self.changed(Change::Grants { room: room.into() });
        Ok((RestoreReport { room: room.into(), name: meta.name.clone(), members: mapped.len(), skipped: skipped.into_iter().collect() }, authors))
    }
}

impl Relay {
    fn backups_dir(&self) -> PathBuf {
        self.data_dir().join("backups")
    }

    /// 產生備份檔的內容。`user` 給了就要是擁有者（HTTP）；管理員在伺服器上用命令列時不檢查。
    pub fn backup(&self, room: &str, user: Option<&User>) -> R<Vec<u8>> {
        if !sd_core::workspace::is_valid_doc_id(room) {
            return Err(fail("bad-room", "room ID 只能有英數字、-、_、:"));
        }
        if let Some(u) = user {
            self.accounts.require(room, u, Role::Owner)?;
        }
        let meta = self.accounts.export_room(room)?;
        let source = if meta.generation > 0 { self.sealed_path(room) } else { self.data_dir().join(format!("{room}.db")) };
        if !source.exists() {
            return Err(fail("not-found", "這個工作區在伺服器上還沒有資料"));
        }
        std::fs::create_dir_all(self.backups_dir()).map_err(io)?;
        let tmp = self.backups_dir().join(format!("{room}-{}.tmp", hex::encode(crate::auth::random_id_bytes())));
        let out = (|| {
            let src = Connection::open(&source).map_err(db_err)?;
            src.execute("VACUUM INTO ?1", [tmp.to_string_lossy()]).map_err(db_err)?;
            drop(src);
            let dst = Connection::open(&tmp).map_err(db_err)?;
            dst.execute_batch("CREATE TABLE relay_backup (key TEXT PRIMARY KEY, value TEXT NOT NULL)").map_err(db_err)?;
            dst.execute("INSERT INTO relay_backup (key, value) VALUES ('meta', ?1)", [serde_json::to_string(&meta).map_err(io)?]).map_err(db_err)?;
            drop(dst);
            std::fs::read(&tmp).map_err(io)
        })();
        let _ = std::fs::remove_file(&tmp);
        out
    }

    /// 還原備份成這台 Relay 上的工作區（`room` 沒給就用原本的 ID）。`owner` 成為擁有者。
    pub fn restore(&self, data: &[u8], owner: &User, room: Option<&str>) -> R<RestoreReport> {
        std::fs::create_dir_all(self.backups_dir()).map_err(io)?;
        let tmp = self.backups_dir().join(format!("restore-{}.tmp", hex::encode(crate::auth::random_id_bytes())));
        std::fs::write(&tmp, data).map_err(io)?;
        let out = self.restore_file(&tmp, owner, room);
        let _ = std::fs::remove_file(&tmp);
        out
    }

    fn restore_file(&self, tmp: &Path, owner: &User, room: Option<&str>) -> R<RestoreReport> {
        let meta: BackupMeta = {
            let conn = Connection::open(tmp).map_err(|_| fail("bad-backup", "不是 share-doc 的備份檔"))?;
            let json: Option<String> = conn
                .query_row("SELECT value FROM relay_backup WHERE key = 'meta'", [], |r| r.get(0))
                .optional()
                .map_err(|_| fail("bad-backup", "不是 share-doc 的備份檔"))?;
            let meta: BackupMeta = serde_json::from_str(&json.ok_or_else(|| fail("bad-backup", "不是 share-doc 的備份檔"))?).map_err(|e| fail("bad-backup", format!("備份檔格式錯誤：{e}")))?;
            if meta.format != BACKUP_FORMAT {
                return Err(fail("bad-backup", format!("不支援的備份格式：{}", meta.format)));
            }
            conn.execute_batch("DROP TABLE relay_backup").map_err(db_err)?;
            meta
        };
        let room = room.unwrap_or(&meta.room).to_owned();
        // E2EE：密文和簽章綁定了 room ID（aad），換了 ID 就解不開、驗不過
        if meta.generation > 0 && room != meta.room {
            return Err(fail("e2ee-room-id", "端對端加密的工作區還原時不能換 ID（內容綁定了原本的 ID）"));
        }
        if !sd_core::workspace::is_valid_doc_id(&room) {
            return Err(fail("bad-room", "room ID 只能有英數字、-、_、:"));
        }
        let target = if meta.generation > 0 { self.sealed_path(&room) } else { self.data_dir().join(format!("{room}.db")) };
        if target.exists() || self.data_dir().join(format!("{room}.db")).exists() || self.sealed_path(&room).exists() {
            return Err(fail("room-exists", "這台 Relay 上已經有同一個 ID 的工作區"));
        }
        // 先登記帳號資料庫（檢查 room 不存在），再放檔案
        let (report, authors) = self.accounts.import_room(&room, owner, &meta)?;
        let placed = (|| {
            if meta.generation > 0 {
                // 紀錄和快照的作者換成這台 Relay 上的使用者 ID（簽章用 ID 找公鑰）
                let conn = Connection::open(tmp).map_err(db_err)?;
                for (old, new) in &authors {
                    conn.execute("UPDATE entries SET author = ?2 WHERE author = ?1", params![old, new]).map_err(db_err)?;
                    conn.execute("UPDATE snapshots SET author = ?2 WHERE author = ?1", params![old, new]).map_err(db_err)?;
                }
            }
            std::fs::copy(tmp, &target).map_err(io)
        })();
        if let Err(e) = placed {
            let _ = self.accounts.db().execute("DELETE FROM rooms WHERE id = ?1", [&room]);
            return Err(e);
        }
        Ok(report)
    }
}
