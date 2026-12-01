//! Web 版用的 wasm 綁定。持久化由 JS（IndexedDB）負責：
//! JS 開啟 workspace 時用 `hydrate` 載入資料；`applyUpdate` 成功後，JS 再把 update 寫進 IndexedDB。

use js_sys::{Array, Uint8Array};
use sd_core::{NullStore, Workspace};
use wasm_bindgen::prelude::*;

fn js_err(e: sd_core::Error) -> JsError {
    JsError::new(&e.to_string())
}

#[wasm_bindgen]
pub struct WasmWorkspace {
    inner: Workspace,
}

#[wasm_bindgen]
impl WasmWorkspace {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmWorkspace {
        WasmWorkspace { inner: Workspace::open(Box::new(NullStore)) }
    }

    /// 載入 IndexedDB 裡的快照和 update（Uint8Array 陣列），不會觸發持久化。
    pub fn hydrate(&mut self, id: &str, chunks: Array) -> Result<(), JsError> {
        let chunks: Vec<Vec<u8>> = chunks.iter().map(|c| Uint8Array::new(&c).to_vec()).collect();
        self.inner.hydrate(id, &chunks).map_err(js_err)
    }

    #[wasm_bindgen(js_name = loadDoc)]
    pub fn load_doc(&mut self, id: &str) -> Result<Vec<u8>, JsError> {
        self.inner.load_doc(id).map_err(js_err)
    }

    /// 驗證並套用 update；失敗時丟出錯誤，JS 端就不要寫進 IndexedDB。
    #[wasm_bindgen(js_name = applyUpdate)]
    pub fn apply_update(&mut self, id: &str, update: &[u8]) -> Result<(), JsError> {
        self.inner.apply_update(id, update).map_err(js_err)
    }

    #[wasm_bindgen(js_name = queryView)]
    pub fn query_view(&mut self, db_id: &str, view_id: &str, now_ms: f64, tz_offset_min: i32) -> Result<String, JsError> {
        let clock = sd_core::db::Clock { now_ms, tz_offset_min: tz_offset_min as i64 };
        let r = sd_core::db::query_view(&mut self.inner, db_id, view_id, clock).map_err(js_err)?;
        serde_json::to_string(&r).map_err(|e| JsError::new(&e.to_string()))
    }

    #[wasm_bindgen(js_name = checkFormula)]
    pub fn check_formula(&mut self, db_id: &str, expression: &str) -> Result<String, JsError> {
        let r = sd_core::db::check_formula(&mut self.inner, db_id, expression).map_err(js_err)?;
        serde_json::to_string(&r).map_err(|e| JsError::new(&e.to_string()))
    }

    /// 文件還用得到的 blob ID（見 sd_core::gc）；還沒有檔案樹時是 undefined（分不出哪些沒人用）。
    /// Web 版的 blob 在 IndexedDB，記錄和刪除由 JS 做。
    #[wasm_bindgen(js_name = referencedBlobs)]
    pub fn referenced_blobs(&mut self) -> Result<Option<Array>, JsError> {
        Ok(self.inner.referenced_blobs().map_err(js_err)?.map(|ids| ids.iter().map(|id| JsValue::from_str(id)).collect()))
    }

    /// GIF 是否已經載入（Web 版的 blob 在 IndexedDB，JS 要先用 gifLoad 傳進來）。
    #[wasm_bindgen(js_name = gifCached)]
    pub fn gif_cached(&self, blob_id: &str) -> bool {
        self.inner.gif_cached(blob_id)
    }

    #[wasm_bindgen(js_name = gifLoad)]
    pub fn gif_load(&mut self, blob_id: &str, bytes: &[u8]) -> Result<(), JsError> {
        self.inner.gif(blob_id, Some(bytes)).map(|_| ()).map_err(js_err)
    }

    #[wasm_bindgen(js_name = gifInfo)]
    pub fn gif_info(&mut self, blob_id: &str) -> Result<String, JsError> {
        let g = self.inner.gif(blob_id, None).map_err(js_err)?;
        serde_json::to_string(g.info()).map_err(|e| JsError::new(&e.to_string()))
    }

    #[wasm_bindgen(js_name = gifFrame)]
    pub fn gif_frame(&mut self, blob_id: &str, index: u32) -> Result<Vec<u8>, JsError> {
        let g = self.inner.gif(blob_id, None).map_err(js_err)?;
        g.frame(index as usize).map_err(js_err)
    }

    /// 回傳 [meta JSON, RGBA sprite]。
    #[wasm_bindgen(js_name = gifThumbnails)]
    pub fn gif_thumbnails(&mut self, blob_id: &str, max: u32, height: u32) -> Result<Array, JsError> {
        let g = self.inner.gif(blob_id, None).map_err(js_err)?;
        let (meta, data) = g.thumbnails(max as usize, height as usize);
        let out = Array::new();
        out.push(&JsValue::from_str(&serde_json::to_string(&meta).map_err(|e| JsError::new(&e.to_string()))?));
        out.push(&Uint8Array::from(data.as_slice()));
        Ok(out)
    }

    pub fn search(&mut self, query: &str, limit: u32) -> Result<String, JsError> {
        let hits = self.inner.search(query, limit as usize).map_err(js_err)?;
        serde_json::to_string(&hits).map_err(|e| JsError::new(&e.to_string()))
    }

    pub fn backlinks(&mut self, title: &str) -> Result<String, JsError> {
        let links = self.inner.backlinks(title).map_err(js_err)?;
        serde_json::to_string(&links).map_err(|e| JsError::new(&e.to_string()))
    }

    // ── 同步（協定在 sd-core::sync；WebSocket 由 JS 負責） ──

    #[wasm_bindgen(js_name = syncHello)]
    pub fn sync_hello(&self, room: &str, client: &str) -> Vec<u8> {
        sd_core::sync::hello(room, client).encode()
    }

    /// 緊接在 Hello 後面送的登入 token（協定 v2）。
    #[wasm_bindgen(js_name = syncAuth)]
    pub fn sync_auth(&self, token: &str) -> Vec<u8> {
        sd_core::sync::auth(token).encode()
    }

    #[wasm_bindgen(js_name = syncManifest)]
    pub fn sync_manifest(&mut self) -> Result<Vec<u8>, JsError> {
        Ok(self.inner.sync_manifest().map_err(js_err)?.encode())
    }

    /// 處理伺服器送來的訊息。回傳 { kind, version?, code?, message?, payload?, replies: Uint8Array[], applied: [docId, Uint8Array][] }；
    /// 套用的 update 由 JS 寫進 IndexedDB。
    #[wasm_bindgen(js_name = syncReceive)]
    pub fn sync_receive(&mut self, data: &[u8]) -> Result<js_sys::Object, JsError> {
        use sd_core::sync::Received;
        let o = js_sys::Object::new();
        let set = |k: &str, v: &JsValue| {
            let _ = js_sys::Reflect::set(&o, &JsValue::from_str(k), v);
        };
        let replies = Array::new();
        let applied = Array::new();
        match self.inner.sync_receive(data).map_err(js_err)? {
            Received::Welcome { version } => {
                set("kind", &"welcome".into());
                set("version", &JsValue::from(version));
            }
            Received::Error { code, message } => {
                set("kind", &"error".into());
                set("code", &code.into());
                set("message", &message.into());
            }
            Received::Awareness { payload } => {
                set("kind", &"awareness".into());
                set("payload", &Uint8Array::from(payload.as_slice()).into());
            }
            Received::Access { role, docs } => {
                set("kind", &"access".into());
                set("role", &role.into());
                let list = Array::new();
                for (id, role) in docs {
                    let pair = Array::new();
                    pair.push(&JsValue::from_str(&id));
                    pair.push(&JsValue::from_str(&role));
                    list.push(&pair);
                }
                set("docs", &list);
            }
            Received::Sync(out) => {
                set("kind", &"sync".into());
                for m in out.replies {
                    replies.push(&Uint8Array::from(m.encode().as_slice()));
                }
                for (doc, u) in out.applied {
                    let pair = Array::new();
                    pair.push(&JsValue::from_str(&doc));
                    pair.push(&Uint8Array::from(u.as_slice()));
                    applied.push(&pair);
                }
            }
        }
        set("replies", &replies);
        set("applied", &applied);
        Ok(o)
    }

    #[wasm_bindgen(js_name = syncEncodeUpdate)]
    pub fn sync_encode_update(&self, doc_id: &str, update: &[u8]) -> Vec<u8> {
        sd_core::sync::Message::Update { doc: doc_id.to_owned(), update: update.to_vec() }.encode()
    }

    /// 游標、在線狀態：payload 由 JS 編碼（Relay 不解讀，直接轉播給同一個 room 的其他連線）。
    #[wasm_bindgen(js_name = syncEncodeAwareness)]
    pub fn sync_encode_awareness(&self, payload: &[u8]) -> Vec<u8> {
        sd_core::sync::Message::Awareness { payload: payload.to_vec() }.encode()
    }

    /// 匯出：回傳 [files: [path, Uint8Array][], assets: [blobId, path][]]。`mimes` 是 {blobId: mime} 的 JSON。
    #[wasm_bindgen(js_name = exportWorkspace)]
    pub fn export_workspace(&mut self, mimes: &str) -> Result<Array, JsError> {
        let mimes: std::collections::HashMap<String, String> = serde_json::from_str(mimes).unwrap_or_default();
        let b = sd_core::transfer::export_workspace(&mut self.inner, &|id| mimes.get(id).cloned()).map_err(js_err)?;
        let files = Array::new();
        for f in b.files {
            let pair = Array::new();
            pair.push(&JsValue::from_str(&f.path));
            pair.push(&Uint8Array::from(f.data.as_slice()));
            files.push(&pair);
        }
        let assets = Array::new();
        for (id, path) in b.assets {
            let pair = Array::new();
            pair.push(&JsValue::from_str(&id));
            pair.push(&JsValue::from_str(&path));
            assets.push(&pair);
        }
        let out = Array::new();
        out.push(&files);
        out.push(&assets);
        Ok(out)
    }

    #[wasm_bindgen(js_name = listDocs)]
    pub fn list_docs(&self) -> Result<Vec<String>, JsError> {
        self.inner.list_docs().map_err(js_err)
    }
}

impl Default for WasmWorkspace {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen(js_name = isValidDocId)]
pub fn is_valid_doc_id(id: &str) -> bool {
    sd_core::workspace::is_valid_doc_id(id)
}

/// 匯入計畫：輸入 [path, Uint8Array][]，回傳 [docs: [id, update][], blobs: [mime, data][], 摘要 JSON]。
/// 不修改任何 workspace，由 JS 把 docs 和 blobs 寫進新的 workspace（同時寫入 IndexedDB）。
#[wasm_bindgen(js_name = planImport)]
pub fn plan_import(files: Array) -> Result<Array, JsError> {
    let files: Vec<(String, Vec<u8>)> = files
        .iter()
        .map(|p| {
            let pair = Array::from(&p);
            (pair.get(0).as_string().unwrap_or_default(), Uint8Array::new(&pair.get(1)).to_vec())
        })
        .collect();
    let plan = sd_core::transfer::plan_import(&files).map_err(js_err)?;
    let docs = Array::new();
    for (id, u) in &plan.docs {
        let pair = Array::new();
        pair.push(&JsValue::from_str(id));
        pair.push(&Uint8Array::from(u.as_slice()));
        docs.push(&pair);
    }
    let blobs = Array::new();
    for (m, d) in &plan.blobs {
        let pair = Array::new();
        pair.push(&JsValue::from_str(m));
        pair.push(&Uint8Array::from(d.as_slice()));
        blobs.push(&pair);
    }
    let report = serde_json::json!({ "notes": plan.notes, "databases": plan.databases, "rows": plan.rows, "blobs": plan.blobs.len(), "warnings": plan.warnings });
    let out = Array::new();
    out.push(&docs);
    out.push(&blobs);
    out.push(&JsValue::from_str(&report.to_string()));
    Ok(out)
}
