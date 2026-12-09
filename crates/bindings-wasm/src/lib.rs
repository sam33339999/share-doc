//! Web 版用的 wasm 綁定。持久化由 JS（IndexedDB）負責：
//! JS 開啟 workspace 時用 `hydrate` 載入資料；`applyUpdate` 成功後，JS 再把 update 寫進 IndexedDB。

use js_sys::{Array, Uint8Array};
use sd_core::engine::{self, SyncEngine};
use sd_core::{NullStore, Workspace};
use wasm_bindgen::prelude::*;

fn js_err(e: sd_core::Error) -> JsError {
    JsError::new(&e.to_string())
}

#[wasm_bindgen]
pub struct WasmWorkspace {
    inner: Workspace,
    /// 同步引擎（E2EE 的 session）。
    engine: SyncEngine,
}

#[wasm_bindgen]
impl WasmWorkspace {
    #[wasm_bindgen(constructor)]
    pub fn new() -> WasmWorkspace {
        let mut inner = Workspace::open(Box::new(NullStore));
        // NullStore 不保存版本：新的版本放在待取清單，JS 用 takeNewVersions 拿走存進 IndexedDB
        inner.enable_history(Box::new(|| js_sys::Date::now() as i64));
        WasmWorkspace { inner, engine: SyncEngine::new() }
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

    /// 跟 applyUpdate 一樣，但不自動存版本（別的分頁送來的修改、合併快照時重新套用的 update）。
    #[wasm_bindgen(js_name = applyUpdateQuiet)]
    pub fn apply_update_quiet(&mut self, id: &str, update: &[u8]) -> Result<(), JsError> {
        self.inner.apply_update_quiet(id, update).map_err(js_err)
    }

    /// 還沒存進 IndexedDB 的新版本，Version[] 的 JSON（見 sd_core::history）。
    #[wasm_bindgen(js_name = takeNewVersions)]
    pub fn take_new_versions(&mut self) -> Result<String, JsError> {
        serde_json::to_string(&self.inner.take_new_versions()).map_err(|e| JsError::new(&e.to_string()))
    }

    /// 把目前的正文存成版本（kind：manual / restore），回傳 VersionMeta 的 JSON；版本本身要用 takeNewVersions 拿。
    #[wasm_bindgen(js_name = saveVersion)]
    pub fn save_version(&mut self, doc_id: &str, kind: &str, name: Option<String>) -> Result<Option<String>, JsError> {
        let kind = match kind {
            "manual" => sd_core::history::VersionKind::Manual,
            "restore" => sd_core::history::VersionKind::Restore,
            _ => return Err(JsError::new(&format!("不支援的版本種類：{kind}"))),
        };
        let m = self.inner.save_version(doc_id, kind, name.as_deref()).map_err(js_err)?;
        m.map(|m| serde_json::to_string(&m).map_err(|e| JsError::new(&e.to_string()))).transpose()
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

    #[wasm_bindgen(js_name = cardPages)]
    pub fn card_pages(&mut self, limit: u32) -> Result<String, JsError> {
        let pages = self.inner.card_pages(limit as usize).map_err(js_err)?;
        serde_json::to_string(&pages).map_err(|e| JsError::new(&e.to_string()))
    }

    #[wasm_bindgen(js_name = openTasks)]
    pub fn open_tasks(&mut self, limit: u32) -> Result<String, JsError> {
        let tasks = self.inner.open_tasks(limit as usize).map_err(js_err)?;
        serde_json::to_string(&tasks).map_err(|e| JsError::new(&e.to_string()))
    }

    /// 上次存在 IndexedDB 的搜尋索引：開啟時（hydrate 之後、第一次搜尋之前）交給 Rust。
    #[wasm_bindgen(js_name = searchIndexRestore)]
    pub fn search_index_restore(&mut self, data: &[u8]) {
        self.inner.restore_search_index(data.to_vec());
    }

    /// 索引有變的話回傳要存進 IndexedDB 的內容，沒有變（或還沒用過搜尋）回傳 undefined。
    #[wasm_bindgen(js_name = searchIndexSnapshot)]
    pub fn search_index_snapshot(&mut self) -> Result<Option<Vec<u8>>, JsError> {
        self.inner.search_index_snapshot().map_err(js_err)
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
        self.engine.manifest(&mut self.inner).map_err(js_err)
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
        match self.engine.receive(&mut self.inner, data).map_err(js_err)? {
            Received::Mode { generation } => {
                set("kind", &"mode".into());
                set("generation", &JsValue::from(generation));
            }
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

    /// 本地的修改要送出的訊息。E2EE 還不能送時回傳 undefined（但會記住有沒送出的修改，離線時也要呼叫）。
    #[wasm_bindgen(js_name = syncEncodeUpdate)]
    pub fn sync_encode_update(&mut self, doc_id: &str, update: &[u8]) -> Result<Option<Vec<u8>>, JsError> {
        self.engine.encode_update(doc_id, update).map_err(js_err)
    }

    /// 游標、在線狀態：payload 由 JS 編碼（E2EE 時文件 ID 之後的部分會加密）。
    #[wasm_bindgen(js_name = syncEncodeAwareness)]
    pub fn sync_encode_awareness(&mut self, payload: &[u8]) -> Result<Vec<u8>, JsError> {
        self.engine.encode_awareness(payload).map_err(js_err)
    }

    #[wasm_bindgen(js_name = syncDisconnected)]
    pub fn sync_disconnected(&mut self) {
        self.engine.disconnected();
    }

    // ── E2EE（金鑰都是 base64） ──

    /// 開始 E2EE 的同步（參數見 napi 的同名函式）。回傳目前的世代。
    #[wasm_bindgen(js_name = e2eeStart)]
    pub fn e2ee_start(&mut self, room: &str, me: &str, account: &str, state: &[u8], keys: &str) -> Result<u32, JsError> {
        let account = engine::unb64(account).map_err(js_err)?;
        self.engine.start_e2ee(room, me, &account, state, keys).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeStop)]
    pub fn e2ee_stop(&mut self) {
        self.engine.stop_e2ee();
    }

    #[wasm_bindgen(js_name = e2eePull)]
    pub fn e2ee_pull(&mut self) -> Result<Vec<u8>, JsError> {
        self.engine.pull(&mut self.inner).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeTakeState)]
    pub fn e2ee_take_state(&mut self) -> Option<Vec<u8>> {
        self.engine.take_state()
    }

    #[wasm_bindgen(js_name = e2eeRefreshKeys)]
    pub fn e2ee_refresh_keys(&mut self, keys: &str) -> Result<u32, JsError> {
        self.engine.refresh_keys(keys).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeInboxPublic)]
    pub fn e2ee_inbox_public(&self) -> Result<String, JsError> {
        let (generation, public) = self.engine.inbox_public().map_err(js_err)?;
        Ok(serde_json::json!({ "generation": generation, "public": public }).to_string())
    }

    #[wasm_bindgen(js_name = e2eeOpenInbox)]
    pub fn e2ee_open_inbox(&self, generation: u32, record: &str) -> Result<String, JsError> {
        self.engine.open_inbox(generation, record).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeIndex)]
    pub fn e2ee_index(&mut self) -> Result<String, JsError> {
        self.engine.index(&mut self.inner).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeGuestWraps)]
    pub fn e2ee_guest_wraps(&mut self, guests: &str) -> Result<String, JsError> {
        self.engine.guest_wraps(&mut self.inner, guests).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeOpenMeta)]
    pub fn e2ee_open_meta(&self, doc: &str, meta: &str) -> Result<String, JsError> {
        self.engine.open_meta(doc, meta).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeGenerations)]
    pub fn e2ee_generations(&self) -> Vec<u32> {
        self.engine.generations()
    }

    #[wasm_bindgen(js_name = e2eeWorkspaceKey)]
    pub fn e2ee_workspace_key(&self, generation: u32) -> Option<String> {
        self.engine.workspace_key(generation).map(|k| engine::b64(&k))
    }

    #[wasm_bindgen(js_name = e2eeBlobRelayId)]
    pub fn e2ee_blob_relay_id(&self, plain_id: &str) -> Result<String, JsError> {
        self.engine.blob_relay_id(plain_id).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeSealBlob)]
    pub fn e2ee_seal_blob(&self, plain_id: &str, data: &[u8]) -> Result<Vec<u8>, JsError> {
        self.engine.seal_blob(plain_id, data).map_err(js_err)
    }

    #[wasm_bindgen(js_name = e2eeOpenBlob)]
    pub fn e2ee_open_blob(&self, plain_id: &str, sealed: &[u8]) -> Result<Vec<u8>, JsError> {
        self.engine.open_blob(plain_id, sealed).map_err(js_err)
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

// ── E2EE 的金鑰管理（不需要 workspace；金鑰都是 base64） ──

/// 新的帳號金鑰：{ secret, public, recoveryCode, backup, fingerprint } 的 JSON。
#[wasm_bindgen(js_name = cryptoNewAccount)]
pub fn crypto_new_account() -> String {
    serde_json::to_string(&engine::new_account()).expect("JSON 編碼不會失敗")
}

/// 用恢復碼解開備份，回傳 [私鑰, 公鑰]。
#[wasm_bindgen(js_name = cryptoRestoreAccount)]
pub fn crypto_restore_account(backup: &str, code: &str) -> Result<Vec<String>, JsError> {
    let (s, p) = engine::restore_account(backup, code).map_err(js_err)?;
    Ok(vec![s, p])
}

#[wasm_bindgen(js_name = cryptoPublicOf)]
pub fn crypto_public_of(secret: &str) -> Result<String, JsError> {
    engine::public_of(secret).map_err(js_err)
}

#[wasm_bindgen(js_name = cryptoFingerprint)]
pub fn crypto_fingerprint(public: &str) -> Result<String, JsError> {
    engine::fingerprint(public).map_err(js_err)
}

#[wasm_bindgen(js_name = cryptoNewWorkspaceKey)]
pub fn crypto_new_workspace_key() -> String {
    engine::new_workspace_key()
}

#[wasm_bindgen(js_name = cryptoWrapKey)]
pub fn crypto_wrap_key(public: &str, key: &str) -> Result<String, JsError> {
    engine::wrap_key(public, key).map_err(js_err)
}

#[wasm_bindgen(js_name = e2eeSealSnapshot)]
pub fn e2ee_seal_snapshot(room: &str, me: &str, account: &str, workspace_key: &str, doc: &str, state: &[u8]) -> Result<Vec<u8>, JsError> {
    engine::seal_snapshot(room, me, account, workspace_key, doc, state).map_err(js_err)
}

#[wasm_bindgen(js_name = cryptoNewDeviceRequest)]
pub fn crypto_new_device_request() -> Vec<String> {
    let (s, p, c) = engine::new_device_request();
    vec![s, p, c]
}

#[wasm_bindgen(js_name = cryptoDeviceCode)]
pub fn crypto_device_code(public: &str) -> Result<String, JsError> {
    engine::device_code(public).map_err(js_err)
}

#[wasm_bindgen(js_name = cryptoOpenDeviceApproval)]
pub fn crypto_open_device_approval(secret: &str, sealed: &str) -> Result<String, JsError> {
    engine::open_device_approval(secret, sealed).map_err(js_err)
}

#[wasm_bindgen(js_name = cryptoNewLinkKey)]
pub fn crypto_new_link_key() -> Vec<String> {
    let (f, p) = engine::new_link_key();
    vec![f, p]
}

#[wasm_bindgen(js_name = cryptoRewrapLinkItems)]
pub fn crypto_rewrap_link_items(fragment: &str, items: &str, target: &str) -> Result<String, JsError> {
    engine::rewrap_link_items(fragment, items, target).map_err(js_err)
}

/// 訪客上傳圖片：回傳 [Relay 上的 ID, 給收件匣的紀錄, 密文]。
#[wasm_bindgen(js_name = e2eeSealGuestUpload)]
pub fn e2ee_seal_guest_upload(inbox: &str, plain_id: &str, data: &[u8]) -> Result<Array, JsError> {
    let u = engine::seal_guest_upload(inbox, plain_id, data).map_err(js_err)?;
    let out = Array::new();
    out.push(&JsValue::from_str(&u.relay));
    out.push(&JsValue::from_str(&u.record));
    out.push(&Uint8Array::from(u.sealed.as_slice()));
    Ok(out)
}

#[wasm_bindgen(js_name = e2eeOpenGuestUpload)]
pub fn e2ee_open_guest_upload(record: &str, sealed: &[u8]) -> Result<Vec<u8>, JsError> {
    engine::open_guest_upload(record, sealed).map_err(js_err)
}

#[wasm_bindgen(js_name = e2eeBlobRelayIdWith)]
pub fn e2ee_blob_relay_id_with(workspace_key: &str, plain_id: &str) -> Result<String, JsError> {
    Ok(engine::seal_blob_with(workspace_key, plain_id, &[]).map_err(js_err)?.0)
}

#[wasm_bindgen(js_name = e2eeSealBlobDataWith)]
pub fn e2ee_seal_blob_data_with(workspace_key: &str, plain_id: &str, data: &[u8]) -> Result<Vec<u8>, JsError> {
    Ok(engine::seal_blob_with(workspace_key, plain_id, data).map_err(js_err)?.1)
}

/// 版本歷史的保留規則：`metas` 是同一份文件所有版本的 VersionMeta[] JSON，回傳要刪掉的 ID。
#[wasm_bindgen(js_name = historyPrunePlan)]
pub fn history_prune_plan(metas: &str, now_ms: f64) -> Result<Vec<String>, JsError> {
    let metas: Vec<sd_core::history::VersionMeta> = serde_json::from_str(metas).map_err(|e| JsError::new(&e.to_string()))?;
    Ok(sd_core::history::prune_plan(&metas, now_ms as i64))
}

/// 文字裡的 blob ID（規則跟清 blob 時一樣，見 sd_core::gc::find_blob_ids）。
#[wasm_bindgen(js_name = blobIdsIn)]
pub fn blob_ids_in(text: &str) -> Vec<String> {
    let mut out = std::collections::HashSet::new();
    sd_core::gc::find_blob_ids(text, &mut out);
    out.into_iter().collect()
}
