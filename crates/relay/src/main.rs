//! `sd-relay [--listen 127.0.0.1:8787] [--data ./relay-data] [--registration invite|open]`
//! `sd-relay reset-password <email> [--data ./relay-data]`
//! `sd-relay backup <room> [--out <檔案>] [--data ./relay-data]`
//! `sd-relay restore <檔案> --owner <email> [--room <新的 ID>] [--data ./relay-data]`
//!
//! 也可以用環境變數 `SD_RELAY_LISTEN`、`SD_RELAY_DATA`、`SD_RELAY_REGISTRATION`。`sd-relay --version` 顯示版本。

use std::path::PathBuf;

use sd_relay::auth::{Accounts, Registration};

const USAGE: &str = "用法：sd-relay [--listen 127.0.0.1:8787] [--data ./relay-data] [--registration invite|open] [--version]
      sd-relay reset-password <email> [--data ./relay-data]
      sd-relay backup <room> [--out <檔案>] [--data ./relay-data]
      sd-relay restore <檔案> --owner <email> [--room <新的 ID>] [--data ./relay-data]

  --listen         監聽的位址（預設 127.0.0.1:8787；環境變數 SD_RELAY_LISTEN）
  --data           資料夾：帳號存在 accounts.sqlite，每個 room 一個 SQLite 檔（預設 ./relay-data；環境變數 SD_RELAY_DATA）
  --registration   invite（預設）：要有邀請才能註冊；open：知道位址的人都能註冊（環境變數 SD_RELAY_REGISTRATION）
                   第一個註冊的人是管理員，不用邀請。工作區的邀請連結也能用來註冊。

  reset-password   忘記密碼時，由管理員在伺服器上換成臨時密碼（會登出那個人的所有裝置）
  backup           把整個工作區（內容、圖片、成員、E2EE 的金鑰資訊）存成一個檔案（預設 <room>.sdbackup）
  restore          把備份還原成這台 Relay 上的工作區：--owner 是擁有者（要先有帳號），其他成員依 email 對應

沒有任何筆記、資料列用到的 blob 連續 30 天後會自動刪掉（每 6 小時檢查一次）。";

#[tokio::main]
async fn main() {
    let mut listen = std::env::var("SD_RELAY_LISTEN").unwrap_or_else(|_| "127.0.0.1:8787".into());
    let mut data = PathBuf::from(std::env::var("SD_RELAY_DATA").unwrap_or_else(|_| "relay-data".into()));
    let mut registration = std::env::var("SD_RELAY_REGISTRATION").unwrap_or_else(|_| "invite".into());
    let mut reset: Option<String> = None;
    let mut backup: Option<String> = None;
    let mut restore: Option<String> = None;
    let mut out: Option<PathBuf> = None;
    let mut owner: Option<String> = None;
    let mut room: Option<String> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--listen" => listen = args.next().unwrap_or_else(|| die("--listen 後面要接位址")),
            "--data" => data = args.next().map(PathBuf::from).unwrap_or_else(|| die("--data 後面要接資料夾")),
            "--registration" => registration = args.next().unwrap_or_else(|| die("--registration 後面要接 invite 或 open")),
            "reset-password" => reset = Some(args.next().unwrap_or_else(|| die("reset-password 後面要接 email"))),
            "backup" => backup = Some(args.next().unwrap_or_else(|| die("backup 後面要接 room ID"))),
            "restore" => restore = Some(args.next().unwrap_or_else(|| die("restore 後面要接備份檔"))),
            "--out" => out = Some(args.next().map(PathBuf::from).unwrap_or_else(|| die("--out 後面要接檔案"))),
            "--owner" => owner = Some(args.next().unwrap_or_else(|| die("--owner 後面要接 email"))),
            "--room" => room = Some(args.next().unwrap_or_else(|| die("--room 後面要接 room ID"))),
            "-V" | "--version" => {
                println!("sd-relay {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "-h" | "--help" => {
                println!("{USAGE}");
                return;
            }
            other => die(&format!("不認得的參數：{other}")),
        }
    }
    let registration = match registration.as_str() {
        "invite" => Registration::Invite,
        "open" => Registration::Open,
        other => die(&format!("--registration 只能是 invite 或 open，收到 {other}")),
    };

    if let Some(email) = reset {
        let accounts = Accounts::open(&data.join("accounts.sqlite"), registration).unwrap_or_else(|e| die(&e));
        match accounts.reset_password(&email) {
            Ok(password) => println!("{email} 的臨時密碼：{password}\n登入後請到設定頁的「帳號」改密碼。"),
            Err(e) => die(&e.message),
        }
        return;
    }

    let relay = sd_relay::Relay::new(data.clone(), registration).unwrap_or_else(|e| die(&e));

    if let Some(room) = backup {
        let bytes = relay.backup(&room, None).unwrap_or_else(|e| die(&e.message));
        let path = out.unwrap_or_else(|| PathBuf::from(format!("{room}.sdbackup")));
        std::fs::write(&path, &bytes).unwrap_or_else(|e| die(&format!("無法寫入 {}：{e}", path.display())));
        println!("已備份 {room} 到 {}（{} bytes）", path.display(), bytes.len());
        return;
    }
    if let Some(file) = restore {
        let email = owner.unwrap_or_else(|| die("restore 要用 --owner 指定擁有者的 email"));
        let user = relay.accounts.user_by_email(&email).unwrap_or_else(|e| die(&e.message)).unwrap_or_else(|| die(&format!("這台 Relay 上沒有 {email} 這個帳號")));
        let bytes = std::fs::read(&file).unwrap_or_else(|e| die(&format!("無法讀取 {file}：{e}")));
        let r = relay.restore(&bytes, &user, room.as_deref()).unwrap_or_else(|e| die(&e.message));
        println!("已還原成工作區 {}（{}），對應到 {} 位成員", r.room, r.name, r.members);
        if !r.skipped.is_empty() {
            println!("這台 Relay 上沒有帳號、沒有帶過去：{}", r.skipped.join(", "));
        }
        return;
    }
    let listener = tokio::net::TcpListener::bind(&listen).await.unwrap_or_else(|e| die(&format!("無法監聽 {listen}：{e}")));
    let addr = listener.local_addr().map(|a| a.to_string()).unwrap_or(listen);
    // 測試和腳本靠這一行知道實際的埠號（--listen 127.0.0.1:0 時）
    println!("sd-relay {} listening on ws://{addr}/sync (data: {})", env!("CARGO_PKG_VERSION"), data.display());
    let mode = match registration {
        Registration::Invite => "只限邀請",
        Registration::Open => "開放註冊",
    };
    if relay.accounts.user_count().unwrap_or(0) == 0 {
        eprintln!("[relay] 還沒有任何帳號：第一個註冊的人會是管理員（註冊模式：{mode}）");
    } else {
        eprintln!("[relay] 註冊模式：{mode}");
    }
    let shutdown = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    if let Err(e) = sd_relay::serve(listener, relay, shutdown).await {
        die(&e.to_string());
    }
}

fn die(msg: &str) -> ! {
    eprintln!("sd-relay: {msg}\n\n{USAGE}");
    std::process::exit(2)
}
