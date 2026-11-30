# share-doc MVP 範圍

> 決定日期：2026-11-30。MVP = **只在本地使用（單機、個人用）**。機制設計見 [architecture.md](architecture.md)。
>
> **狀態：P0 已全部完成（M0–M5）。** 與原計畫不同的地方見文末「實作備註」。

## 原則
- 多語系：從 M0 就搭好 i18n 架構，先做繁體中文，之後加英文。
- 資料模型從第一天就用 CRDT（yrs / Yjs），之後接上 Relay 不用重寫。
- 協定層的 payload envelope 照常保留，給之後的同步和 E2EE 使用。
- 平台：**桌面版（Electron）為主**，Web 版（wasm）為輔。手機往後挪。

## P0：MVP 一定要有

### Workspace 與檔案
- 本地 workspace：可以建立、切換、開啟多個。
- 檔案樹：資料夾、Note、Database；可以新增、刪除、改名、拖曳移動。
- 刪除先進垃圾桶，可以還原。

### 編輯器
- Markdown 原始碼 + live preview（CodeMirror 6）。
- Mermaid 圖表（pele）。
- 圖片：拖曳或貼上，以內容雜湊存成 blob。
- 筆記之間的內部連結：`[[ ]]`。

### Database
- 欄位型別：text、number、select、multi_select、date、checkbox、url。
- relation、rollup。
- 基本 formula：四則運算、比較、`if`、字串、日期、`prop()`。
- 檢視：表格、看板；可以篩選、排序、分組。
- 每一列可以點開成一頁，有自己的正文。

### 媒體：GIF 時間軸
- 解碼、時間軸、縮圖預覽、拖曳跳轉、逐格前進後退、調整播放速度。

### 搜尋
- 全域全文搜尋：在 Rust 裡自己做 n-gram 索引，中英文都能搜。

### 資料安全（本地版特別重要）
- 匯出整個 workspace 成 `.md`、`_database.yaml`、`assets/`，格式跟 GitHub Bridge 相同。
- 從匯出的資料夾匯入。
- Web 版：呼叫 `navigator.storage.persist()`，降低瀏覽器清掉資料的機率；並提醒使用者定期匯出。

## MVP 之後追加（2026-11-30）
- ✅ 三種顯示模式：原始碼、混合、預覽（每篇筆記記住，`Ctrl+E` 切換）
- ✅ 版面：區塊置中、靠左、靠右；多個區塊並排、欄寬比例（右鍵選單）
- ✅ `:::block` 區塊元素；選取後浮出擺放工具列（顯示選到幾個區塊）
- ✅ 分割模式（像 HackMD）：左邊原始碼、右邊即時預覽、雙向捲動同步、可拖曳的分隔線
- ✅ `/` 選單：列出支援的 Markdown 語法和版面指令（右邊顯示語法），選了插入範本；中文名稱或英文關鍵字都能搜尋，每種編輯模式都能用
- ✅ 程式碼區塊上色：Shiki（和 VS Code 同一套文法，亮暗主題各一組顏色），預覽和編輯器顏色一致；語言文法按需載入
- ✅ 看板可以用多選欄位分組：卡片出現在它的每個選項欄；拖到別欄只換掉來源欄的選項，拖到「無」只移除來源欄的選項
- ✅ 看板可以用關聯（relation）分組：每一欄是目標資料庫的一列（照那邊的列順序，那邊新增一列就多一欄），可以拿另一個資料庫當共用的「狀態」清單
- ✅ relation 欄位可以設定「只能連一筆」（schema 的 `limit: 1`）：選另一筆會取代原本的；看板拖曳就是搬家。舊資料存了好幾筆不主動刪，讀取、匯出、匯入都只取第一筆
- ✅ 輸入法：用 CDP 模擬組字，手動清單裡能自動化的項目改成 E2E（`m9-ime.spec.ts`）
- ✅ 拆包：Database、GIF 播放器、pele、fflate 延遲載入（Web 主 bundle 2.28MB → 1.37MB）
- ✅ 反向連結：筆記底部「連結到這篇」，列出正文有 `[[標題]]` 的筆記和資料列（Rust 在更新搜尋索引時順便解析）
- ✅ 快速切換（Ctrl+P）：沒輸入時最近開過的在前（Enter 回上一篇）；標題比對分級排序；可以轉到全文搜尋
- ✅ Relay 最小版本（v2 的第一步，提前驗證架構）：`sd-relay` + 桌面版 / Web 版的同步設定、「加入 Relay 上的工作區」、
  狀態燈號；離線修改在重新連線後合併。圖片和 GIF 也會同步（Relay 的 HTTP）。還沒有帳號、權限、E2EE（見 architecture.md 5.2）
- ✅ 共編游標（2026-12-01）：同一篇筆記或資料列裡看得到別人的游標、選取範圍和名稱，標題列顯示正在看這篇的人；
  名稱和顏色在設定頁設定（沒設定時是「訪客 1234」）。格式和機制見 architecture.md 第 5 節的 Awareness
- 之後：在畫面上拖曳調整欄寬；資料庫頁面也顯示反向連結

## P1：MVP 後段
- ✅ 桌面版持續鏡像一份唯讀的 `.md` 資料夾（方案 B）：工作區選單「鏡像到資料夾」；修改後約 0.8 秒寫出，只寫有變的檔案，改名、刪除會跟著變；只刪自己寫過的檔案（`.share-doc/mirror.json`），不會覆蓋非空的資料夾。
- Database：person、file 欄位型別；~~日曆~~（✅ 2026-11-30：月曆、點格子新增、拖曳改日期、沒有日期的列可以拖進來）、相簿、列表檢視；list 函式（`map`、`filter`、`let`）。
- GIF 自動切段落和可連結的時間點（`#t=`、`#frame=`）。
- ✅ GitHub 單向匯出和手動匯入（客戶端）。在本地版裡，這也是備份和跨裝置搬資料的方法。實作改用 GitHub REST API 而不是 gix（理由見 architecture.md 8.0）。

## 之後（v2 以後）
- Relay 同步（可以自架）、帳號、權限、分享連結。
- E2EE（每個 workspace 可選開啟）。
- 手機版（Capacitor + uniffi）。
- 版本歷史、留言、通知。
- GitHub 雙向同步。
- DuckDB 分析和 Parquet 匯出（等做 server sync 時再評估）。
- GIF 轉 MP4 / WebM。

## 實作備註（P0 完成時）

| 項目 | 原計畫 | 實際 | 之後 |
|---|---|---|---|
| 搜尋索引 | 存在 SQLite / IndexedDB | 放在記憶體，第一次搜尋時建立，之後增量更新 | 資料量變大時再持久化 |
| GIF 衍生資料 | 存成附屬 blob | 需要時計算，快取在記憶體 | 做同步時再存，讓協作者不用重算 |
| 路由 | TanStack Router | Zustand 狀態（單一視窗不需要 URL 路由） | 需要多視窗或深層連結時再加 |
| 匯出範圍 | 整個 workspace | 不含垃圾桶裡的項目；formula、rollup 不寫入 | — |
| 前端套件大小 | 需要時才載入頁面 | ✅ Database 頁面、GIF 播放器、pele、fflate 改成 `import()` 延遲載入：Web 主 bundle 2.28MB → 1.37MB（gzip 461KB），桌面 4.26MB → 2.87MB | 剩下的是 React、CodeMirror、Yjs 等核心；延遲載入的資源載完透過 `editor/src/lazy.ts` 通知重畫 |
| 輸入法 | 手動測試清單 | 用 CDP 模擬組字，清單裡能自動化的項目都改成 E2E（`m9-ime.spec.ts`）；選字框位置、Firefox / Safari 仍要手動 | 每個版本發布前跑剩下的手動項目 |
| macOS / Windows 安裝檔 | — | 設定已寫好（dmg、nsis），只在 Linux 實際產生並測試 | CI 的 macOS / Windows 節點產生 |
