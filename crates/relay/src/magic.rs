//! Magic link 登入：用 email 收一個連結，在瀏覽器按一下就登入 App（不用密碼）。
//!
//! 1. App `POST /api/login/magic { email }` → 回 `{ id, poll }`（poll 只有 App 知道）。有這個帳號才寄信；
//!    沒有帳號也回一樣的東西（之後一直是「等待中」直到過期），不會透露誰有帳號。
//! 2. 信裡的連結 `<relay>/login/<code>`：瀏覽器打開是一個「登入 share-doc」按鈕（GET 不改任何東西，
//!    信箱的連結掃描不會誤觸），按下（POST）才算核准。
//! 3. App 每隔幾秒 `POST /api/login/magic/poll { id, poll }`：核准了就拿到 session token（只拿得到一次）。
//!
//! 連結 15 分鐘失效；同一個 email 一小時最多 5 次。寄信：`--mail-command`（例如 `sendmail -t`，信從 stdin 給）
//! 或 `--mail-dir`（開發、測試：信存成 .eml 檔）。兩個都沒設定就不提供 magic link。

use std::path::PathBuf;

use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::auth::{db_err, now_ms, Accounts, AuthError, User, R};

/// 連結多久失效。
pub const MAGIC_TTL_MS: i64 = 15 * 60 * 1000;
/// 同一個 email 一小時最多要求幾次。
const MAGIC_PER_HOUR: i64 = 5;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS magic_links (
  id TEXT PRIMARY KEY,
  poll_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  created INTEGER NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0
);
";

pub(crate) fn migrate(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())
}

/// 寄信的方式。
#[derive(Debug, Clone)]
pub enum Mailer {
    /// 把整封信（含標頭）從 stdin 交給這個指令，例如 `sendmail -t`。
    Command { command: String, from: String },
    /// 存成 .eml 檔（開發、測試用）。
    Dir { dir: PathBuf, from: String },
}

fn random_token() -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(crate::auth::random_id_bytes()) + &base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(crate::auth::random_id_bytes())
}

fn hash(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

/// 信的內容（RFC 5322，UTF-8 純文字）。
fn message(from: &str, to: &str, link: &str) -> String {
    let subject = format!("=?UTF-8?B?{}?=", base64::engine::general_purpose::STANDARD.encode("登入 share-doc"));
    format!(
        "From: {from}\r\nTo: {to}\r\nSubject: {subject}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n\
         點這個連結登入 share-doc（15 分鐘內有效）：\r\n\r\n{link}\r\n\r\n如果不是你要求的，忽略這封信就好。\r\n"
    )
}

impl Mailer {
    pub fn send(&self, to: &str, link: &str) -> Result<(), String> {
        match self {
            Mailer::Dir { dir, from } => {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                let safe: String = to.chars().map(|c| if c.is_ascii_alphanumeric() || c == '@' || c == '.' { c } else { '_' }).collect();
                let file = dir.join(format!("{}-{safe}.eml", now_ms()));
                std::fs::write(file, message(from, to, link)).map_err(|e| e.to_string())
            }
            Mailer::Command { command, from } => {
                use std::io::Write;
                let mut child = if cfg!(windows) {
                    std::process::Command::new("cmd").args(["/C", command]).stdin(std::process::Stdio::piped()).spawn()
                } else {
                    std::process::Command::new("sh").args(["-c", command]).stdin(std::process::Stdio::piped()).spawn()
                }
                .map_err(|e| format!("無法執行寄信指令：{e}"))?;
                child.stdin.take().ok_or("沒有 stdin")?.write_all(message(from, to, link).as_bytes()).map_err(|e| e.to_string())?;
                let status = child.wait().map_err(|e| e.to_string())?;
                if status.success() { Ok(()) } else { Err(format!("寄信指令失敗（{status}）")) }
            }
        }
    }
}

/// 一次要求的結果：給 App 的 id 和 poll；有帳號時還有要寄出去的連結碼和收件人。
pub struct MagicRequest {
    pub id: String,
    pub poll: String,
    pub send: Option<(String, String)>,
}

impl Accounts {
    /// 要求寄 magic link。
    pub fn magic_start(&self, email: &str) -> R<MagicRequest> {
        let email = email.trim().to_lowercase();
        if !email.contains('@') || email.len() > 254 {
            return Err(AuthError::new("bad-email", "email 格式不對"));
        }
        let conn = self.db();
        conn.execute("DELETE FROM magic_links WHERE created < ?1", [now_ms() - MAGIC_TTL_MS * 4]).map_err(db_err)?;
        let recent: i64 = conn.query_row("SELECT count(*) FROM magic_links WHERE email = ?1 AND created >= ?2", params![email, now_ms() - 60 * 60 * 1000], |r| r.get(0)).map_err(db_err)?;
        if recent >= MAGIC_PER_HOUR {
            return Err(AuthError::new("rate-limited", "要求太多次了，請一小時後再試"));
        }
        let user: Option<String> = conn.query_row("SELECT id FROM users WHERE email = ?1", [&email], |r| r.get(0)).optional().map_err(db_err)?;
        let (id, poll, code) = (random_token(), random_token(), random_token());
        conn.execute(
            "INSERT INTO magic_links (id, poll_hash, code_hash, email, user_id, created) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, hash(&poll), hash(&code), email, user, now_ms()],
        )
        .map_err(db_err)?;
        Ok(MagicRequest { id, poll, send: user.map(|_| (email, code)) })
    }

    /// 在瀏覽器按下「登入」：核准這個連結。
    pub fn magic_approve(&self, code: &str) -> R<()> {
        let n = self
            .db()
            .execute(
                "UPDATE magic_links SET approved = 1 WHERE code_hash = ?1 AND user_id IS NOT NULL AND approved = 0 AND created >= ?2",

                params![hash(code), now_ms() - MAGIC_TTL_MS],
            )
            .map_err(db_err)?;
        if n == 0 {
            return Err(AuthError::new("invite-invalid", "這個登入連結無效或已經過期，請在 App 重新要求"));
        }
        Ok(())
    }

    /// 連結還有效嗎（顯示確認頁用）。
    pub fn magic_valid(&self, code: &str) -> R<bool> {
        Ok(self
            .db()
            .query_row(
                "SELECT 1 FROM magic_links WHERE code_hash = ?1 AND user_id IS NOT NULL AND approved = 0 AND created >= ?2",
                params![hash(code), now_ms() - MAGIC_TTL_MS],
                |_| Ok(()),
            )
            .optional()
            .map_err(db_err)?
            .is_some())
    }

    /// App 詢問：核准了就發 session token（只發一次），還沒就回 None。
    pub fn magic_poll(&self, id: &str, poll: &str) -> R<Option<(User, String)>> {
        let mut conn = self.db();
        let tx = conn.transaction().map_err(db_err)?;
        let row: Option<(Option<String>, i64, bool)> = tx
            .query_row("SELECT user_id, created, approved FROM magic_links WHERE id = ?1 AND poll_hash = ?2", params![id, hash(poll)], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? != 0))
            })
            .optional()
            .map_err(db_err)?;
        let Some((user_id, created, approved)) = row else { return Err(AuthError::new("expired", "這個登入要求不在了，請重新要求")) };
        let used: i64 = tx.query_row("SELECT approved FROM magic_links WHERE id = ?1", [id], |r| r.get(0)).map_err(db_err)?;
        if used == 2 {
            return Err(AuthError::new("expired", "這個登入要求已經用過了"));
        }
        if created < now_ms() - MAGIC_TTL_MS {
            tx.execute("DELETE FROM magic_links WHERE id = ?1", [id]).map_err(db_err)?;
            tx.commit().map_err(db_err)?;
            return Err(AuthError::new("expired", "登入連結已經過期，請重新要求"));
        }
        let (Some(user_id), true) = (user_id, approved) else { return Ok(None) };
        // 用過的留著（算進一小時的次數），標成 2
        tx.execute("UPDATE magic_links SET approved = 2 WHERE id = ?1", [id]).map_err(db_err)?;
        let token = Self::issue_session(&tx, &user_id)?;
        let user = Self::user_by_id(&tx, &user_id)?;
        tx.commit().map_err(db_err)?;
        Ok(Some((user, token)))
    }
}
