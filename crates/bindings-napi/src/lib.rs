//! Electron（main process）用的 Node-API 綁定。
//! 走 Node-API，ABI 穩定：同一個 .node 檔在 Node 26 和 Electron 內建的 Node 24 都能載入。

use std::sync::Mutex;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use sd_core::engine::{self, SyncEngine};
use sd_core::Workspace;
use sd_storage::SqliteStore;

fn to_napi(e: sd_core::Error) -> napi::Error {
    napi::Error::from_reason(e.to_string())
}

#[napi(object)]
pub struct JsBlobRef {
    pub id: String,
    pub mime: String,
    pub size: u32,
}

#[napi(object)]
pub struct JsBlob {
    pub mime: String,
    pub data: Buffer,
}

/// 清掉沒人用的 blob 的結果（見 sd_core::gc）。
#[napi(object)]
pub struct JsBlobGcReport {
    pub used: u32,
    pub pending: u32,
    pub deleted: Vec<String>,
    pub freed: f64,
}

#[napi(object)]
pub struct JsGifThumbs {
    /// GifThumbsMeta 的 JSON
    pub meta: String,
    pub data: Buffer,
}

#[napi(object)]
pub struct JsFile {
    pub path: String,
    pub data: Buffer,
}

#[napi(object)]
pub struct JsAsset {
    pub blob_id: String,
    pub path: String,
}

#[napi(object)]
pub struct JsApplied {
    pub doc_id: String,
    pub update: Buffer,
}

/// 收到一則同步訊息的處理結果。kind：welcome / error / awareness / sync
#[napi(object)]
pub struct JsSyncReceived {
    pub kind: String,
    pub version: Option<u32>,
    pub code: Option<String>,
    pub message: Option<String>,
    pub payload: Option<Buffer>,
    pub replies: Vec<Buffer>,
    pub applied: Vec<JsApplied>,
    /// kind = "access"：工作區的角色（只有單篇權限時是空字串）。
    pub role: Option<String>,
    /// kind = "access"：單篇層級的權限。
    pub docs: Option<Vec<JsDocAccess>>,
    /// kind = "mode"：0 = 明文，其他 = E2EE 的金鑰世代（協定 v3）。
    pub generation: Option<u32>,
}

#[napi(object)]
pub struct JsDocAccess {
    pub doc_id: String,
    pub role: String,
}

#[napi(object)]
pub struct JsExport {
    pub files: Vec<JsFile>,
    pub assets: Vec<JsAsset>,
}

pub enum GifJob {
    Info,
    Frame(u32),
    Thumbnails { max: u32, height: u32 },
}

pub enum GifOutput {
    Info(String),
    Frame(Vec<u8>),
    Thumbnails(String, Vec<u8>),
}

/// 在 libuv 執行緒解碼 GIF 和畫格。
pub struct GifTask {
    gif: sd_core::media::GifHandle,
    job: GifJob,
}

impl Task for GifTask {
    type Output = GifOutput;
    type JsValue = Either3<String, Buffer, JsGifThumbs>;

    fn compute(&mut self) -> Result<GifOutput> {
        let json = |e: serde_json::Error| napi::Error::from_reason(e.to_string());
        let g = self.gif.resolve().map_err(to_napi)?;
        Ok(match self.job {
            GifJob::Info => GifOutput::Info(serde_json::to_string(g.info()).map_err(json)?),
            GifJob::Frame(i) => GifOutput::Frame(g.frame(i as usize).map_err(to_napi)?),
            GifJob::Thumbnails { max, height } => {
                let (meta, data) = g.thumbnails(max as usize, height as usize);
                GifOutput::Thumbnails(serde_json::to_string(&meta).map_err(json)?, data)
            }
        })
    }

    fn resolve(&mut self, _env: Env, out: GifOutput) -> Result<Self::JsValue> {
        Ok(match out {
            GifOutput::Info(s) => Either3::A(s),
            GifOutput::Frame(d) => Either3::B(d.into()),
            GifOutput::Thumbnails(meta, data) => Either3::C(JsGifThumbs { meta, data: data.into() }),
        })
    }
}

#[napi]
pub struct NativeWorkspace {
    inner: Mutex<Workspace>,
    /// 同步引擎（E2EE 的 session）。要同時鎖兩個時，先鎖 engine 再鎖 inner。
    engine: Mutex<SyncEngine>,
}

#[napi]
impl NativeWorkspace {
    /// 打開（或建立）位於 `path` 的 SQLite workspace。
    #[napi(factory)]
    pub fn open(path: String) -> Result<Self> {
        let store = SqliteStore::open(path).map_err(to_napi)?;
        Ok(Self::with_store(store))
    }

    /// 只存在記憶體裡的 workspace（測試用）。
    #[napi(factory)]
    pub fn open_in_memory() -> Result<Self> {
        let store = SqliteStore::open_in_memory().map_err(to_napi)?;
        Ok(Self::with_store(store))
    }

    fn with_store(store: SqliteStore) -> Self {
        let mut ws = Workspace::open(Box::new(store));
        ws.enable_history(Box::new(|| {
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
        }));
        Self { inner: Mutex::new(ws), engine: Mutex::new(SyncEngine::new()) }
    }

    fn ws(&self) -> std::sync::MutexGuard<'_, Workspace> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn engine(&self) -> std::sync::MutexGuard<'_, SyncEngine> {
        self.engine.lock().unwrap_or_else(|p| p.into_inner())
    }

    #[napi]
    pub fn load_doc(&self, id: String) -> Result<Buffer> {
        Ok(self.ws().load_doc(&id).map_err(to_napi)?.into())
    }

    #[napi]
    pub fn apply_update(&self, id: String, update: Buffer) -> Result<()> {
        self.ws().apply_update(&id, &update).map_err(to_napi)
    }

    #[napi]
    pub fn list_docs(&self) -> Result<Vec<String>> {
        self.ws().list_docs().map_err(to_napi)
    }

    #[napi]
    pub fn put_blob(&self, data: Buffer, mime: String) -> Result<JsBlobRef> {
        let r = self.ws().put_blob(&data, &mime).map_err(to_napi)?;
        Ok(JsBlobRef { id: r.id, mime: r.mime, size: r.size })
    }

    /// 執行 Database 的檢視，回傳 JSON（型別見 host-api 的 ViewResult）。
    #[napi]
    pub fn query_view(&self, db_id: String, view_id: String, now_ms: f64, tz_offset_min: i32) -> Result<String> {
        let clock = sd_core::db::Clock { now_ms, tz_offset_min: tz_offset_min as i64 };
        let r = sd_core::db::query_view(&mut self.ws(), &db_id, &view_id, clock).map_err(to_napi)?;
        serde_json::to_string(&r).map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn check_formula(&self, db_id: String, expression: String) -> Result<String> {
        let r = sd_core::db::check_formula(&mut self.ws(), &db_id, &expression).map_err(to_napi)?;
        serde_json::to_string(&r).map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn has_blob(&self, id: String) -> Result<bool> {
        self.ws().has_blob(&id).map_err(to_napi)
    }

    // GIF：main thread 只查快取、讀原始檔；解碼和畫格在 libuv 的背景執行緒做（播放時每秒要好幾十格，
    // 放在 main thread 會讓整個視窗沒有回應）。

    /// GifInfo 的 JSON。
    #[napi(ts_return_type = "Promise<string>")]
    pub fn gif_info(&self, blob_id: String) -> Result<AsyncTask<GifTask>> {
        Ok(AsyncTask::new(GifTask { gif: self.ws().gif_handle(&blob_id, None).map_err(to_napi)?, job: GifJob::Info }))
    }

    /// 第 index 格的完整畫面（RGBA）。
    #[napi(ts_return_type = "Promise<Buffer>")]
    pub fn gif_frame(&self, blob_id: String, index: u32) -> Result<AsyncTask<GifTask>> {
        Ok(AsyncTask::new(GifTask { gif: self.ws().gif_handle(&blob_id, None).map_err(to_napi)?, job: GifJob::Frame(index) }))
    }

    #[napi(ts_return_type = "Promise<JsGifThumbs>")]
    pub fn gif_thumbnails(&self, blob_id: String, max: u32, height: u32) -> Result<AsyncTask<GifTask>> {
        Ok(AsyncTask::new(GifTask {
            gif: self.ws().gif_handle(&blob_id, None).map_err(to_napi)?,
            job: GifJob::Thumbnails { max, height },
        }))
    }

    /// 全文搜尋，回傳 SearchHit[] 的 JSON。
    #[napi]
    pub fn search(&self, query: String, limit: u32) -> Result<String> {
        let hits = self.ws().search(&query, limit as usize).map_err(to_napi)?;
        serde_json::to_string(&hits).map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    /// 反向連結：正文裡有 [[title]] 的筆記和資料列，回傳 Backlink[] 的 JSON。
    #[napi]
    pub fn backlinks(&self, title: String) -> Result<String> {
        let links = self.ws().backlinks(&title).map_err(to_napi)?;
        serde_json::to_string(&links).map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    /// 所有正文裡沒完成的待辦（`- [ ]`），回傳 OpenTask[] 的 JSON。
    #[napi]
    pub fn open_tasks(&self, limit: u32) -> Result<String> {
        let tasks = self.ws().open_tasks(limit as usize).map_err(to_napi)?;
        serde_json::to_string(&tasks).map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    /// 正文裡可能有複習卡片的筆記和資料列，回傳 CardPage[] 的 JSON。
    #[napi]
    pub fn card_pages(&self, limit: u32) -> Result<String> {
        let pages = self.ws().card_pages(limit as usize).map_err(to_napi)?;
        serde_json::to_string(&pages).map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    // ── 版本歷史（見 sd_core::history；回傳 JSON，型別見 host-api 的 VersionMeta / Version） ──

    /// 某份文件的版本（新的在前），VersionMeta[] 的 JSON。
    #[napi]
    pub fn list_versions(&self, doc_id: String) -> Result<String> {
        let v = self.ws().list_versions(&doc_id).map_err(to_napi)?;
        serde_json::to_string(&v).map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    /// Version 的 JSON；找不到時是 null。
    #[napi]
    pub fn get_version(&self, id: String) -> Result<Option<String>> {
        let v = self.ws().get_version(&id).map_err(to_napi)?;
        v.map(|v| serde_json::to_string(&v).map_err(|e| napi::Error::from_reason(e.to_string()))).transpose()
    }

    /// 把目前的正文存成版本（kind：manual / restore），回傳 VersionMeta 的 JSON；沒有存的話是 null。
    #[napi]
    pub fn save_version(&self, doc_id: String, kind: String, name: Option<String>) -> Result<Option<String>> {
        let kind = match kind.as_str() {
            "manual" => sd_core::history::VersionKind::Manual,
            "restore" => sd_core::history::VersionKind::Restore,
            _ => return Err(napi::Error::from_reason(format!("不支援的版本種類：{kind}"))),
        };
        let m = self.ws().save_version(&doc_id, kind, name.as_deref()).map_err(to_napi)?;
        m.map(|m| serde_json::to_string(&m).map_err(|e| napi::Error::from_reason(e.to_string()))).transpose()
    }

    #[napi]
    pub fn rename_version(&self, id: String, name: Option<String>) -> Result<bool> {
        self.ws().rename_version(&id, name.as_deref()).map_err(to_napi)
    }

    #[napi]
    pub fn delete_version(&self, id: String) -> Result<()> {
        self.ws().delete_version(&id).map_err(to_napi)
    }

    /// 搜尋索引有變的話存進 SQLite（下次開啟時只重建改過的文件）。有存的話回傳 true。
    #[napi]
    pub fn save_search_index(&self) -> Result<bool> {
        self.ws().save_search_index().map_err(to_napi)
    }

    // ── 同步（協定在 sd-core::sync；WebSocket 由 JS 負責） ──

    /// 連線後的第一則訊息。
    #[napi]
    pub fn sync_hello(&self, room: String, client: String) -> Buffer {
        sd_core::sync::hello(&room, &client).encode().into()
    }

    /// 緊接在 Hello 後面送的登入 token（協定 v2）。
    #[napi]
    pub fn sync_auth(&self, token: String) -> Buffer {
        sd_core::sync::auth(&token).encode().into()
    }

    /// 所有文件的 state vector（明文：收到 Welcome / Mode 之後送出）。
    #[napi]
    pub fn sync_manifest(&self) -> Result<Buffer> {
        let mut e = self.engine();
        Ok(e.manifest(&mut self.ws()).map_err(to_napi)?.into())
    }

    /// 處理伺服器送來的訊息；套用的 update 已經寫進 SQLite。
    #[napi]
    pub fn sync_receive(&self, data: Buffer) -> Result<JsSyncReceived> {
        use sd_core::sync::Received;
        let mut r = JsSyncReceived { kind: String::new(), version: None, code: None, message: None, payload: None, replies: vec![], applied: vec![], role: None, docs: None, generation: None };
        let mut e = self.engine();
        let received = e.receive(&mut self.ws(), &data).map_err(to_napi)?;
        match received {
            Received::Mode { generation } => {
                r.kind = "mode".into();
                r.generation = Some(generation);
            }
            Received::Welcome { version } => {
                r.kind = "welcome".into();
                r.version = Some(version as u32);
            }
            Received::Error { code, message } => {
                r.kind = "error".into();
                r.code = Some(code);
                r.message = Some(message);
            }
            Received::Awareness { payload } => {
                r.kind = "awareness".into();
                r.payload = Some(payload.into());
            }
            Received::Access { role, docs } => {
                r.kind = "access".into();
                r.role = Some(role);
                r.docs = Some(docs.into_iter().map(|(doc_id, role)| JsDocAccess { doc_id, role }).collect());
            }
            Received::Sync(o) => {
                r.kind = "sync".into();
                r.replies = o.replies.iter().map(|m| m.encode().into()).collect();
                r.applied = o.applied.into_iter().map(|(doc_id, u)| JsApplied { doc_id, update: u.into() }).collect();
            }
        }
        Ok(r)
    }

    /// 把本地的 update 包成要送出的訊息。E2EE 還不能送（還沒 Pull 完、只能檢視）時回傳 null，但會記住有沒送出的修改，
    /// 所以離線時也要呼叫。
    #[napi]
    pub fn sync_encode_update(&self, doc_id: String, update: Buffer) -> Result<Option<Buffer>> {
        Ok(self.engine().encode_update(&doc_id, &update).map_err(to_napi)?.map(Into::into))
    }

    /// 游標、在線狀態：payload 由 JS 編碼（E2EE 時文件 ID 之後的部分會加密）。
    #[napi]
    pub fn sync_encode_awareness(&self, payload: Buffer) -> Result<Buffer> {
        Ok(self.engine().encode_awareness(&payload).map_err(to_napi)?.into())
    }

    /// 斷線（E2EE：下次連上重新 Pull）。
    #[napi]
    pub fn sync_disconnected(&self) {
        self.engine().disconnected();
    }

    // ── E2EE（設計見 docs/architecture.md 第 6 節；金鑰都是 base64） ──

    /// 開始 E2EE 的同步：`account` 是帳號私鑰，`state` 是上次 e2eeTakeState 存的，`keys` 是 Relay 的 /api/rooms/{room}/e2ee。
    /// 回傳目前的世代；還沒拿到金鑰時丟出含 "e2ee-no-key" 的錯誤。
    #[napi(js_name = "e2eeStart")]
    pub fn e2ee_start(&self, room: String, me: String, account: String, state: Buffer, keys: String) -> Result<u32> {
        let account = engine::unb64(&account).map_err(to_napi)?;
        self.engine().start_e2ee(&room, &me, &account, &state, &keys).map_err(to_napi)
    }

    #[napi(js_name = "e2eeStop")]
    pub fn e2ee_stop(&self) {
        self.engine().stop_e2ee();
    }

    /// 連上 E2EE 的 room 後送的 Pull。
    #[napi(js_name = "e2eePull")]
    pub fn e2ee_pull(&self) -> Result<Buffer> {
        let mut e = self.engine();
        Ok(e.pull(&mut self.ws()).map_err(to_napi)?.into())
    }

    /// 同步狀態有變的話回傳要存的內容。
    #[napi(js_name = "e2eeTakeState")]
    pub fn e2ee_take_state(&self) -> Option<Buffer> {
        self.engine().take_state().map(Into::into)
    }

    /// 重新拿到金鑰資訊（定期檢查時），回傳新的訪客金鑰數。
    #[napi(js_name = "e2eeRefreshKeys")]
    pub fn e2ee_refresh_keys(&self, keys: String) -> Result<u32> {
        self.engine().refresh_keys(&keys).map_err(to_napi)
    }

    /// 收件匣的公鑰（成員）：`{generation, public}` 的 JSON。
    #[napi(js_name = "e2eeInboxPublic")]
    pub fn e2ee_inbox_public(&self) -> Result<String> {
        let (generation, public) = self.engine().inbox_public().map_err(to_napi)?;
        Ok(serde_json::json!({ "generation": generation, "public": public }).to_string())
    }

    /// 成員：打開收件匣的一筆，回傳 `{plain, relay, key}` 的 JSON。
    #[napi(js_name = "e2eeOpenInbox")]
    pub fn e2ee_open_inbox(&self, generation: u32, record: String) -> Result<String> {
        self.engine().open_inbox(generation, &record).map_err(to_napi)
    }

    /// 權限索引 `{hash, entries}` 的 JSON（成員）。
    #[napi(js_name = "e2eeIndex")]
    pub fn e2ee_index(&self) -> Result<String> {
        let e = self.engine();
        e.index(&mut self.ws()).map_err(to_napi)
    }

    /// 依本地的檔案樹把金鑰包給訪客（`guests` 是 Relay 的訪客清單），回傳要上傳的 JSON。
    #[napi(js_name = "e2eeGuestWraps")]
    pub fn e2ee_guest_wraps(&self, guests: String) -> Result<String> {
        let e = self.engine();
        e.guest_wraps(&mut self.ws(), &guests).map_err(to_napi)
    }

    /// 解開權限索引裡的標題，回傳 `{title, order}` 的 JSON。
    #[napi(js_name = "e2eeOpenMeta")]
    pub fn e2ee_open_meta(&self, doc: String, meta: String) -> Result<String> {
        self.engine().open_meta(&doc, &meta).map_err(to_napi)
    }

    /// 有哪幾代的工作區金鑰。
    #[napi(js_name = "e2eeGenerations")]
    pub fn e2ee_generations(&self) -> Vec<u32> {
        self.engine().generations()
    }

    /// 某一代的工作區金鑰（補包、換金鑰用）。
    #[napi(js_name = "e2eeWorkspaceKey")]
    pub fn e2ee_workspace_key(&self, generation: u32) -> Option<String> {
        self.engine().workspace_key(generation).map(|k| engine::b64(&k))
    }

    #[napi(js_name = "e2eeBlobRelayId")]
    pub fn e2ee_blob_relay_id(&self, plain_id: String) -> Result<String> {
        self.engine().blob_relay_id(&plain_id).map_err(to_napi)
    }

    #[napi(js_name = "e2eeSealBlob")]
    pub fn e2ee_seal_blob(&self, plain_id: String, data: Buffer) -> Result<Buffer> {
        Ok(self.engine().seal_blob(&plain_id, &data).map_err(to_napi)?.into())
    }

    /// 解開 blob 並確認內容雜湊等於 ID。
    #[napi(js_name = "e2eeOpenBlob")]
    pub fn e2ee_open_blob(&self, plain_id: String, sealed: Buffer) -> Result<Buffer> {
        Ok(self.engine().open_blob(&plain_id, &sealed).map_err(to_napi)?.into())
    }

    /// 匯出整個 workspace（asset 的內容由 JS 另外寫入）。
    #[napi]
    pub fn export_workspace(&self) -> Result<JsExport> {
        let bundle = sd_core::transfer::export_workspace_with_store(&mut self.ws()).map_err(to_napi)?;
        Ok(JsExport {
            files: bundle.files.into_iter().map(|f| JsFile { path: f.path, data: f.data.into() }).collect(),
            assets: bundle.assets.into_iter().map(|(blob_id, path)| JsAsset { blob_id, path }).collect(),
        })
    }

    /// 匯入檔案（通常是剛建立的空 workspace），回傳摘要 JSON。
    #[napi]
    pub fn import_files(&self, files: Vec<JsFile>) -> Result<String> {
        let files: Vec<(String, Vec<u8>)> = files.into_iter().map(|f| (f.path, f.data.to_vec())).collect();
        let plan = sd_core::transfer::plan_import(&files).map_err(to_napi)?;
        sd_core::transfer::apply_import(&mut self.ws(), &plan).map_err(to_napi)?;
        Ok(serde_json::json!({ "notes": plan.notes, "databases": plan.databases, "rows": plan.rows, "blobs": plan.blobs.len(), "warnings": plan.warnings }).to_string())
    }

    /// 所有 blob 的 ID（給 blob 同步用）。
    #[napi]
    pub fn list_blobs(&self) -> Result<Vec<String>> {
        self.ws().list_blobs().map_err(to_napi)
    }

    /// 本地文件還用得到的 blob（從檔案樹走得到的筆記、資料庫、資料列，包括垃圾桶）。還沒有檔案樹時是空的。
    #[napi]
    pub fn referenced_blobs(&self) -> Result<Vec<String>> {
        Ok(self.ws().referenced_blobs().map_err(to_napi)?.unwrap_or_default().into_iter().collect())
    }

    /// 沒人用、等著被清掉的 blob。
    #[napi]
    pub fn unused_blobs(&self) -> Result<Vec<String>> {
        Ok(self.ws().store().blob_orphans().map_err(to_napi)?.into_iter().map(|(id, _)| id).collect())
    }

    /// 標記並清掉沒人用的 blob（連續 grace_ms 都沒人用才刪）。
    #[napi]
    pub fn gc_blobs(&self, now_ms: f64, grace_ms: f64) -> Result<JsBlobGcReport> {
        let r = self.ws().gc_blobs(now_ms as i64, grace_ms as i64).map_err(to_napi)?;
        Ok(JsBlobGcReport { used: r.used, pending: r.pending, deleted: r.deleted, freed: r.freed })
    }

    #[napi]
    pub fn get_blob(&self, id: String) -> Result<Option<JsBlob>> {
        Ok(self
            .ws()
            .get_blob(&id)
            .map_err(to_napi)?
            .map(|(mime, data)| JsBlob { mime, data: data.into() }))
    }
}

// ── E2EE 的金鑰管理（不需要 workspace；金鑰都是 base64） ──

/// 新的帳號金鑰：{ secret, public, recoveryCode, backup, fingerprint } 的 JSON。
#[napi]
pub fn crypto_new_account() -> String {
    serde_json::to_string(&engine::new_account()).expect("JSON 編碼不會失敗")
}

/// 用恢復碼解開備份，回傳 [私鑰, 公鑰]。
#[napi]
pub fn crypto_restore_account(backup: String, code: String) -> Result<Vec<String>> {
    let (s, p) = engine::restore_account(&backup, &code).map_err(to_napi)?;
    Ok(vec![s, p])
}

#[napi]
pub fn crypto_public_of(secret: String) -> Result<String> {
    engine::public_of(&secret).map_err(to_napi)
}

#[napi]
pub fn crypto_fingerprint(public: String) -> Result<String> {
    engine::fingerprint(&public).map_err(to_napi)
}

#[napi]
pub fn crypto_new_workspace_key() -> String {
    engine::new_workspace_key()
}

/// 把金鑰包給某把公鑰。
#[napi]
pub fn crypto_wrap_key(public: String, key: String) -> Result<String> {
    engine::wrap_key(&public, &key).map_err(to_napi)
}

/// 從明文轉換：一份文件的加密快照（直接 PUT 給 Relay 的 staging）。
#[napi(js_name = "e2eeSealSnapshot")]
pub fn e2ee_seal_snapshot(room: String, me: String, account: String, workspace_key: String, doc: String, state: Buffer) -> Result<Buffer> {
    Ok(engine::seal_snapshot(&room, &me, &account, &workspace_key, &doc, &state).map_err(to_napi)?.into())
}

/// 新裝置要求核准：[臨時私鑰, 臨時公鑰, 6 位數驗證碼]。
#[napi(js_name = "cryptoNewDeviceRequest")]
pub fn crypto_new_device_request() -> Vec<String> {
    let (s, p, c) = engine::new_device_request();
    vec![s, p, c]
}

#[napi(js_name = "cryptoDeviceCode")]
pub fn crypto_device_code(public: String) -> Result<String> {
    engine::device_code(&public).map_err(to_napi)
}

#[napi(js_name = "cryptoOpenDeviceApproval")]
pub fn crypto_open_device_approval(secret: String, sealed: String) -> Result<String> {
    engine::open_device_approval(&secret, &sealed).map_err(to_napi)
}

/// 新的分享連結金鑰：[放進網址 #k= 的連結金鑰, 連結的公鑰]。
#[napi(js_name = "cryptoNewLinkKey")]
pub fn crypto_new_link_key() -> Vec<String> {
    let (f, p) = engine::new_link_key();
    vec![f, p]
}

/// 把包給分享連結的金鑰改包給自己的公鑰。
#[napi(js_name = "cryptoRewrapLinkItems")]
pub fn crypto_rewrap_link_items(fragment: String, items: String, target: String) -> Result<String> {
    engine::rewrap_link_items(&fragment, &items, &target).map_err(to_napi)
}

#[napi(object)]
pub struct JsGuestUpload {
    pub relay: String,
    pub record: String,
    pub sealed: Buffer,
}

/// 訪客上傳圖片：用隨機金鑰加密，金鑰包給收件匣的公鑰。
#[napi(js_name = "e2eeSealGuestUpload")]
pub fn e2ee_seal_guest_upload(inbox: String, plain_id: String, data: Buffer) -> Result<JsGuestUpload> {
    let u = engine::seal_guest_upload(&inbox, &plain_id, &data).map_err(to_napi)?;
    Ok(JsGuestUpload { relay: u.relay, record: u.record, sealed: u.sealed.into() })
}

/// 成員：用收件匣的紀錄（JSON）解開訪客上傳的圖片。
#[napi(js_name = "e2eeOpenGuestUpload")]
pub fn e2ee_open_guest_upload(record: String, sealed: Buffer) -> Result<Buffer> {
    Ok(engine::open_guest_upload(&record, &sealed).map_err(to_napi)?.into())
}

/// 從明文轉換：blob 在 Relay 上的 ID（用第 1 代的工作區金鑰）。
#[napi(js_name = "e2eeBlobRelayIdWith")]
pub fn e2ee_blob_relay_id_with(workspace_key: String, plain_id: String) -> Result<String> {
    Ok(engine::seal_blob_with(&workspace_key, &plain_id, &[]).map_err(to_napi)?.0)
}

#[napi(js_name = "e2eeSealBlobDataWith")]
pub fn e2ee_seal_blob_data_with(workspace_key: String, plain_id: String, data: Buffer) -> Result<Buffer> {
    Ok(engine::seal_blob_with(&workspace_key, &plain_id, &data).map_err(to_napi)?.1.into())
}
