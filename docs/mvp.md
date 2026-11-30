# share-doc MVP 範圍

> 決定日期：2026-11-30。MVP = **只在本地使用（單機、個人用）**。機制設計見 [architecture.md](architecture.md)。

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

## P1：MVP 後段
- 桌面版持續鏡像一份唯讀的 `.md` 資料夾（方案 B）。
- Database：person、file 欄位型別；日曆、相簿、列表檢視；list 函式（`map`、`filter`、`let`）。
- GIF 自動切段落和可連結的時間點（`#t=`、`#frame=`）。
- GitHub 單向匯出和手動匯入（客戶端，用 gix）。在本地版裡，這也是備份和跨裝置搬資料的方法。

## 之後（v2 以後）
- Relay 同步（可以自架）、帳號、權限、分享連結。
- E2EE（每個 workspace 可選開啟）。
- 手機版（Capacitor + uniffi）。
- 版本歷史、留言、通知。
- GitHub 雙向同步。
- DuckDB 分析和 Parquet 匯出（等做 server sync 時再評估）。
- GIF 轉 MP4 / WebM。
