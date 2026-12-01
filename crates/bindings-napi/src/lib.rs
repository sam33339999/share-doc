//! Electron（main process）用的 Node-API 綁定。
//! 走 Node-API，ABI 穩定：同一個 .node 檔在 Node 26 和 Electron 內建的 Node 24 都能載入。

use std::sync::Mutex;

use napi::bindgen_prelude::*;
use napi_derive::napi;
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
}

#[napi]
impl NativeWorkspace {
    /// 打開（或建立）位於 `path` 的 SQLite workspace。
    #[napi(factory)]
    pub fn open(path: String) -> Result<Self> {
        let store = SqliteStore::open(path).map_err(to_napi)?;
        Ok(Self { inner: Mutex::new(Workspace::open(Box::new(store))) })
    }

    /// 只存在記憶體裡的 workspace（測試用）。
    #[napi(factory)]
    pub fn open_in_memory() -> Result<Self> {
        let store = SqliteStore::open_in_memory().map_err(to_napi)?;
        Ok(Self { inner: Mutex::new(Workspace::open(Box::new(store))) })
    }

    fn ws(&self) -> std::sync::MutexGuard<'_, Workspace> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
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

    /// 所有文件的 state vector（收到 Welcome 之後送出）。
    #[napi]
    pub fn sync_manifest(&self) -> Result<Buffer> {
        Ok(self.ws().sync_manifest().map_err(to_napi)?.encode().into())
    }

    /// 處理伺服器送來的訊息；套用的 update 已經寫進 SQLite。
    #[napi]
    pub fn sync_receive(&self, data: Buffer) -> Result<JsSyncReceived> {
        use sd_core::sync::Received;
        let mut r = JsSyncReceived { kind: String::new(), version: None, code: None, message: None, payload: None, replies: vec![], applied: vec![], role: None, docs: None };
        match self.ws().sync_receive(&data).map_err(to_napi)? {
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

    /// 把本地的 update 包成要送出的訊息。
    #[napi]
    pub fn sync_encode_update(&self, doc_id: String, update: Buffer) -> Buffer {
        sd_core::sync::Message::Update { doc: doc_id, update: update.to_vec() }.encode().into()
    }

    /// 游標、在線狀態：payload 由 JS 編碼（Relay 不解讀，直接轉播給同一個 room 的其他連線）。
    #[napi]
    pub fn sync_encode_awareness(&self, payload: Buffer) -> Buffer {
        sd_core::sync::Message::Awareness { payload: payload.to_vec() }.encode().into()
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
