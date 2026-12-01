//! `sd-relay [--listen 127.0.0.1:8787] [--data ./relay-data]`
//!
//! 也可以用環境變數 `SD_RELAY_LISTEN`、`SD_RELAY_DATA`。`sd-relay --version` 顯示版本。

use std::path::PathBuf;

const USAGE: &str = "用法：sd-relay [--listen 127.0.0.1:8787] [--data ./relay-data] [--version]

  --listen   監聽的位址（預設 127.0.0.1:8787；環境變數 SD_RELAY_LISTEN）
  --data     資料夾，每個 room 一個 SQLite 檔（預設 ./relay-data；環境變數 SD_RELAY_DATA）

沒有任何筆記、資料列用到的 blob 連續 30 天後會自動刪掉（每 6 小時檢查一次）。

注意：這是最小版本，沒有帳號和權限，知道 room ID 就能讀寫。只在本機或信任的區網使用。";

#[tokio::main]
async fn main() {
    let mut listen = std::env::var("SD_RELAY_LISTEN").unwrap_or_else(|_| "127.0.0.1:8787".into());
    let mut data = PathBuf::from(std::env::var("SD_RELAY_DATA").unwrap_or_else(|_| "relay-data".into()));
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--listen" => listen = args.next().unwrap_or_else(|| die("--listen 後面要接位址")),
            "--data" => data = args.next().map(PathBuf::from).unwrap_or_else(|| die("--data 後面要接資料夾")),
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
    let listener = tokio::net::TcpListener::bind(&listen).await.unwrap_or_else(|e| die(&format!("無法監聽 {listen}：{e}")));
    let addr = listener.local_addr().map(|a| a.to_string()).unwrap_or(listen);
    // 測試和腳本靠這一行知道實際的埠號（--listen 127.0.0.1:0 時）
    println!("sd-relay {} listening on ws://{addr}/sync (data: {})", env!("CARGO_PKG_VERSION"), data.display());
    let relay = sd_relay::Relay::new(data);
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
