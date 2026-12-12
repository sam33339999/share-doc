# share-doc 架構設計（機制層）

> 狀態：機制層定案（2026-11-30）。功能範圍另見 MVP 規劃。

## 1. 設計原則

- **本地優先**：本地資料是主要來源，遠端只是可插拔的同步目標。離線是預設狀態。
- **即時協作**：以 CRDT 為核心，多人、多裝置同時編輯會自動合併，不產生衝突檔。
- **可選的 E2EE**：每個 workspace 可以選擇開啟端對端加密（預設開啟）。
- **伺服器可以自架**：Relay 由任何人部署，協定公開並有版本號。
- **一份核心，處處可用**：Rust core 同時跑在伺服器、桌面、手機、Web。

## 2. 整體架構

```
┌──────────────── Client（桌面 / 手機 / Web）────────────────┐
│ UI（TS）：CodeMirror 6 + y-codemirror、Database 檢視、        │
│           GIF 播放器、pele（Mermaid）                        │
│   └─ 只依賴 Host API（TS 介面）                              │
│ ─────────────────────────────────────────────────────────── │
│ Host 實作：host-electron（napi-rs）/ host-capacitor（uniffi）│
│            / host-wasm                                     │
│ ─────────────────────────────────────────────────────────── │
│ Rust core：doc / crypto / sync / serialize / media / storage│
└──────────┬──────────────────────────────────┬──────────────┘
           │ WebSocket（同步 + awareness）       │ HTTPS（blob）
┌──────────▼──────────────────────────────────▼──────────────┐
│ Relay（Rust，可以自架）：Auth、權限、update log、blob、       │
│   快照合併*、搜尋*、GitHub Bridge*   （* 只適用非 E2EE 的 workspace）│
└────────────────────────────────────────────────────────────┘
```

## 3. 資料模型

### 3.1 Workspace Doc
- 檔案樹（資料夾、Note、Database）、metadata 索引、成員清單（在 E2EE 下是加密的）。

### 3.2 Note Doc（每篇一份，需要時才載入）
- `body: Y.Text`：Markdown 原始碼。
- `props: Y.Map`：結構化屬性，匯出時轉成 frontmatter。
- 附件只存參照：`blob:<id>`。

### 3.3 Database Doc
- `schema: Y.Map<propId, {name, type, options}>`
  - type：text / number / select / multi_select / date / checkbox / person / url / file / relation / rollup / formula
- `rows: Y.Map<rowId, Y.Map<propId, value>>`：所有列的屬性值都放在這份 doc。
- 排序：每一列帶 fractional index。
- `views: Y.Map<viewId, {type, filter, sort, group, visibleProps, widths}>`
  - type：table / board / calendar / gallery / list
  - 共用的檢視存在 Doc 裡；個人暫時調整的檢視只存在本地。
- 每一列點開後的正文 = 一份獨立的 Row Page Doc（`body: Y.Text`），需要時才載入。

規則：
- 屬性值以 `propId` 當 key，改欄位名稱不影響資料。
- 修改 schema 時不動舊資料，讀取時才轉型，失敗就標示為無效值。
- formula 和 rollup 不存結果，由客戶端計算。
- relation 存 rowId，可以跨 database；對方被刪除時顯示「已失效」。
- person 存人員 ID 的陣列；人員清單整個 workspace 共用，放在 Workspace Doc 的 `people: Y.Map<personId, {name, color}>`
  （TS：`packages/model/src/people.ts`，Rust：`read_people` / `fill_people`，讀取時填進欄位的 options，之後跟 multi_select 一樣處理）。
  改名會套用到所有資料列；刪除的人員在欄位裡忽略。選人時目前在線的共編者會列成建議（選了才加進清單）。
- file 存 `[{id: blobId, name, mime, size}]`；內容跟圖片一樣是 blob（Relay 的 HTTP 同步，單一檔案最大 256MB，超過 4MB 分段上傳）。
  `Host.blobStatus` 回報每個檔案的同步狀態（synced / pending / remote / missing / local），`BlobSync` 記得哪些 blob 確定在 Relay 上。
- 相簿檢視的封面（`views.cover`）：`"body"` 是正文的第一張圖，或某個 file 欄位的第一張圖；在 Rust 查詢時算好（`ViewResult.covers`）。
  列表檢視就是一列一行（標題加上勾選要顯示的欄位）。
- formula 的清單函式：`map(清單, current…)`、`filter(清單, current…)`（還有 `index`）、`let` / `lets`、`at` / `first` / `last`；
  變數範圍在解析後就檢查（`current` 只能用在 map / filter 的第二個參數裡）。

### 3.3.1 查詢與計算（Database 引擎）
- 分層：**CRDT 負責合併和同步（正確性）→ Rust 求值器負責查詢和計算（只讀）→（之後）DuckDB 負責分析（只讀）**。
- MVP：資料放在記憶體裡，用 Rust 計算（`crates/core/db`）。
  - `query`：Query IR（filter / sort / group / aggregate 的 AST）+ 執行器。
  - `relation`：雙向的 relation 索引。
  - `rollup`：relation + 聚合函式。
  - `formula`：自訂語言（parser → 型別檢查 → 求值器），有依賴關係圖、偵測循環引用、只重算有變動的部分。
- 範圍：P0 做 relation、rollup、基本 formula（運算、`if`、字串、日期、`prop()`）；P1 做 list 函式（`map`、`filter`、`let`、`current`）。
- DuckDB：MVP 不採用（少量寫入慢、wasm 很大、擴充套件預設從網路下載、手機支援不明）。等做 server sync 時再評估要不要用在分析和 Parquet 匯出，接法是把 Query IR 翻譯成 SQL。DuckDB 永遠不參與合併。

### 3.3.2 實作備註（M3）
- 欄位設定、資料列、檢視都存在 Database Doc 的三個 Y.Map（`schema`、`rows`、`views`）；寫入端在 `packages/model/src/database.ts`，讀取和計算在 `crates/core/src/db`。
- 標題欄位和預設檢視使用固定 ID（`title`、`default`），兩個副本同時初始化不會重複。
- select 的選項清單、檢視的篩選和排序設定，各自整包存成一個值（後寫入的覆蓋先寫入的）。多人同時改同一個檢視的篩選時，只會留下一方的設定。
- **接上 Relay 之前要改的資料形狀**（單機版不會發生，同步後才會出現）：
  - multi_select 和 relation 的儲存格是整個陣列存成一個值，也是後寫入的覆蓋先寫入的。兩個人同時改同一列的標籤（例如一人在看板拖曳、一人在表格加標籤），其中一方的修改會消失。要改成每個選項各一個 key（例如 `Y.Map<optionId, true>`，順序另外存），才能正確合併。
  - select / multi_select 的選項清單也一樣：兩個人同時新增選項，只會留下一方的清單。另一方的資料列還存著那個選項 id，但找不到對應的選項，畫面上會顯示成空的。選項清單也要改成 `Y.Map<optionId, {name, color, order}>`。
  - relation 的「只能連一筆」（`limit: 1`）只是讀寫規則，不是資料形狀：兩個人同時選了不同的一筆，合併後陣列可能有兩筆，讀取端只取第一筆存在的列。改成每筆一個 key 之後也要保留這個規則。
  - 讀取端已經把 multi_select 當成集合處理（去掉重複、忽略已刪除的選項：`crates/core/src/db` 的分組和 `stored_value`、`packages/model` 的 `selectedOptionIds`），relation 也一樣（`Engine::linked_ids`、`linkedRowIds`），之後換資料形狀時不用改查詢邏輯。
- `queryView` 的結果型別由 Rust 用 ts-rs 自動產生（`pnpm gen:types` → `packages/host-api/src/generated`），CI 會檢查是否最新。
- 表格：TanStack Table v9 只負責欄寬和拖曳調整，資料列由我們自己渲染（TanStack Virtual）；看板用 dnd-kit（core 6 + sortable）。

### 3.4 Blob（圖片、GIF、檔案）
- 不進 CRDT，以內容定址且不可修改。
- ID：
  - 非 E2EE：`sha256(內容)`
  - E2EE：`HMAC(workspace key, 內容)`，避免外人用已知檔案確認 workspace 裡有它。
- 離線時先放在本地的待上傳佇列，連上線後補傳。本地有快取。
- 衍生資料（GIF 時間軸、縮圖）存成附屬 blob，跟原始 blob 綁在一起。
- 清掉沒人用的 blob（2026-12-01，`crates/core/src/gc.rs`）：
  - 「有人用」= 從檔案樹走得到的文件（workspace 文件、每個節點，**包括垃圾桶裡的**，資料庫的每一列）裡，
    任何字串出現 64 個小寫十六進位字元的片段（`blob:<id>`、`blob:<id>#t=3`、file 欄位的 `id` 都算；寧可多留）。
    永久刪除的節點、刪掉的資料列，文件還留在儲存層但走不到，所以不算。
  - 沒人用的先記下時間（SQLite 的 `blob_orphans`；Web 版是 IndexedDB 的 `blobOrphans`），**連續 30 天**沒人用才刪；期間又被用到就清掉記錄。
    寬限期涵蓋：復原刪掉的圖片、圖片先上傳但引用它的修改還沒同步到、資料列被刪又被別人的修改救回來。
  - 還沒有 workspace 文件時（剛加入 Relay、還沒下載完）分不出來，什麼都不做。
  - 桌面版和 Relay 用 `Workspace::gc_blobs`；Web 版只跟 wasm 拿 `referencedBlobs()`，記錄和刪除在 JS（`planBlobGc`，規則相同）。
    Host 打開工作區一分鐘後清一次，之後每 6 小時；Relay 啟動一分鐘後清所有 room，之後每 6 小時。
  - SQLite 新建立的資料庫用 `auto_vacuum = INCREMENTAL`，刪掉後 `incremental_vacuum` 把空間還給檔案系統；舊的資料庫空間留著重複使用。
  - 補齊時只下載本地文件用得到的、不上傳本地已經標記沒人用的，免得兩邊互相把清掉的 blob 傳回來。按需下載不受影響。
  - 版本歷史（4.4）存的舊版本正文引用的 blob 也算「有人用」：桌面版在 `referenced_blobs` 裡掃 `versions` 資料表，Web 版在 JS 端掃 IndexedDB 的 `versions`。

### 3.5 顯示模式與版面容器
- 四種模式，每篇筆記各自記住（預設混合）：**原始碼**（只有語法上色）、**混合**（live preview）、**分割**（像 HackMD：左邊原始碼、右邊即時預覽）、**預覽**（唯讀 HTML）。`Ctrl+E` 在編輯和預覽之間切換。
- 分割模式的捲動同步：渲染器在每個區塊標上原文行號（`data-line`，版面容器裡的內容也是絕對行號），兩邊用這些錨點換算位置；並排的欄位等位置不遞增的錨點會被略過。中間的分隔線可以拖曳，寬度會記住。
- 版面容器存的是純 Markdown，在 GitHub 上會照字面顯示：
  - `:::center` / `:::left` / `:::right` … `:::`：對齊
  - `:::row [比例…]` … `|||` … `:::`：並排（預設等寬；`:::row 1 2` 是 1:2）；視窗太窄時改成上下排列
  - `:::block` … `:::`：把多個段落、圖包成一組；並排時整組算一欄
  - 可以巢狀；程式碼區塊裡的標記不算；沒有結尾的容器當成一般文字
- 解析在 `packages/editor/src/layout.ts`；預覽模式和混合模式的容器 widget 共用同一個渲染器（markdown-it，關閉原始 HTML），兩邊結果一致。
- 右鍵選單「版面」：包成區塊、置中／靠左／靠右／取消對齊、和下一個區塊並排、取消並排、欄寬比例。有選取範圍時，指令作用在選取到的所有區塊上。
- 選取後浮出的擺放工具列：顯示選到幾個區塊，提供包成區塊、靠左、置中、靠右、並排（每個區塊一欄，至少 2 個）。
- 圖片和 GIF 的大小（v0.26）：跟 Obsidian 一樣寫在說明文字後面，`![說明|300](網址)` 是寬 300px、`![說明|300x200](網址)` 是寬 × 高；
  沒寫就是原本的大小，太寬時縮到版面寬。在 GitHub 上說明文字會多出 `|300`，圖片照常顯示。表格裡的 `|` 要寫成 `\|`。
  - 混合模式和預覽模式（含分割模式右邊、混合模式裡的版面容器和表格）的圖片、GIF 播放器右下角有拖曳把手，放開後只寫寬度（高度照比例）。
    唯讀時沒有把手。原始碼模式直接改文字，`/` 選單的「圖片」插入 `![|300]()`。
  - 混合模式的圖片 widget 知道自己在原文的位置；預覽模式的圖片標上段落行號（`data-line`）和「這一行第幾張同網址的圖片」（`data-nth`），
    放開時用 `findImageInSource` 找回原文（`packages/editor/src/image-size.ts`）。

### 3.5.1 文字格式（v0.29）
- 選取文字後浮出的工具列（跟擺放工具列同一個，`layout-toolbar.ts`）多了：粗體、斜體、底線、刪除線、行內程式碼、螢光筆、文字顏色、清除格式；
  快捷鍵 Ctrl/⌘ + B / I / U / Shift+X / Shift+H / `。唯讀的編輯器沒有工具列。
- Markdown 有的用 Markdown（`**`、`*`、`~~`、`` ` ``）；底線、螢光筆、顏色跟 Obsidian、Typora 一樣寫成 HTML：
  `<u>…</u>`、`<mark>…</mark>`、`<span style="color: #d44c47">…</span>`，存成 .md、推到 GitHub 都還看得懂。
- 渲染（`inline-html.ts`）：預覽（markdown-it 仍然 `html: false`）和混合模式都只認得這三種標籤，顏色只接受 `#hex` 或英文名稱，
  而且只認得**同一行裡成對**的；輸出的 HTML 由我們重新產生，不是把原文放進頁面。其他 HTML 照樣跳脫。
- 顏色選單上的 9 種顏色存淺色主題的色碼，深色主題用 `data-color` 換成比較亮的（`preview.css`，測試檢查兩邊一致）。
- 套用規則（`inline-format.ts`）：已經有那個格式（標記在選取範圍外面，或選取範圍頭尾就是標記）再按一次是拿掉；
  選了好幾行時每一行各自包（行內格式不能跨段落）；改顏色會換掉原本的顏色，不會一層包一層。

### 3.6 HTML 頁面（v0.28）
- 檔案樹的第四種節點 `kind: "html"`。文件結構跟 Note 一樣（`body: Y.Text` 是 HTML 原始碼），所以同步、共編游標、版本歷史、
  清 blob、分享權限都不用另外處理。搜尋索引的是去掉標籤、`<script>`、`<style>` 後的文字（`HitKind::Html`）。
  匯出成 `<標題>.html`（照原樣，manifest 第 3 版）；匯入沒有 manifest 的資料夾時，`.html` 也變成 HTML 頁面。
- 舊版的 App 讀檔案樹時會略過認不得的種類，看不到 HTML 頁面，但不會壞掉。訪客分享（Relay 算權限）要 Relay 也是 v0.28 以上。
- 顯示：原始碼（CodeMirror + HTML 語法）／分割／預覽，每頁各自記住（沒選過時空的頁面用分割、有內容的用預覽）。
- 沙盒（`packages/editor/src/html-sandbox.ts`）：
  - `<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox">`，**沒有 allow-same-origin**：
    內容是不透明來源，碰不到 App 的 DOM、localStorage、IndexedDB、Host API。
  - 不能用 `srcdoc`（會繼承 App 的 CSP，script 跑不了），改成載入 index.html 旁邊的外殼頁 `sandbox.html`，外殼送出 ready 後，
    App 用 postMessage 把 HTML 傳過去，外殼 `document.write` 換掉自己。外殼的 CSP 跟著文件留下來，管得到寫進去的內容。
    內容改了就換一個新的 iframe（打字時延遲 300ms）。
  - 預設不能連網（`sandbox.html`：只有內嵌的 script、樣式和 data: / blob: 資源，`connect-src blob:`）；
    「允許連網」改用 `sandbox-net.html`（https 的 script、樣式、圖片、字型、連線）。這個設定**只存在這台裝置**（localStorage），
    別人不能替你打開。
  - App 的 CSP 改成 `frame-src 'self'`：只能嵌入外殼頁，沙盒裡的頁面也不能把自己導覽到外面的網站；桌面版另外在 `will-frame-navigate` 擋一次。
  - 外殼由兩個 App 的 Vite 設定產生（`sandboxShellPlugin`），開發時由 dev server 提供。
- MCP：`create_html_page` 建立，`read_page` 讀原始碼，`edit_page` 改（跟筆記一樣用 anchor）；用到外部資源或 localStorage 時回覆裡會提醒模型。
- 附帶的檔案（上傳一包 zip）：
  - 資料：頁面 Doc 多一個 `site: Y.Map`，key `bundle` 是一整個值 `{ entry, files: { 路徑: { id, mime, size } } }`（`packages/model/src/site.ts`）。
    入口的 HTML 就是正文（不在 `files` 裡），所以共編、版本歷史、搜尋照舊，舊版的 App 也看得到原始碼（只是相對路徑載不到）。
    其他檔案是 blob；清單是一個值，重新上傳整個換掉。blob 回收把 `site` 當成 Map 根掃（`gc.rs` 的 `MAP_ROOTS`）。
    種類還是 `html`，沒有新的節點種類，Relay 和同步協定都不用改。
  - 顯示（`packages/editor/src/html-bundle.ts`）：沙盒裡沒有檔案也不能連網，所以 App 把 HTML、CSS、JS 裡指到這包檔案的地方換成佔位字串
    `sd-asset://<編號>/`，連同檔案內容 postMessage 給外殼；外殼**在沙盒裡**替每個檔案建 `blob:` 網址（只在建立它的來源有效）、換掉佔位字串再寫入。
    ES module 的相對 `import` 改成 `sd-bundle/<路徑>` 加 import map（`blob:` 不能當相對路徑的基準）。
    HTML 最前面插一段 script 接住執行時才決定的路徑（`fetch`、XHR、`img.src`、`setAttribute('src')`、`new Worker`），
    以及點連結換到這包裡的另一頁（送 `sd-sandbox-navigate`，App 檢查路徑後換頁）。
  - 做不到的：JS 自己用字串組出來、又不經過上面那些入口的路徑；`history.pushState` 的路由（沙盒不能改網址，要用 hash 路由）。
    搜尋只索引入口；版本歷史只記入口的原始碼，舊版本搭配的是現在的檔案。
  - 匯出：`<標題>.site/` 整包（manifest 第 6 版，節點的 `site`：`dir`、`entry`、`files`）。MCP：`read_page` 列出檔案，`read_page_file` 讀文字檔。

### 3.7 電子書（只有桌面版，2026-12-09）

為了「在同一個視窗裡讀書（EPUB、PDF）、問 AI、記筆記」，不是檔案庫：書不是工作區的一部分。

- **書只存在這台裝置**：renderer 的 IndexedDB `sd-books`（`packages/app-shell/src/books.ts`），跟 AI 對話一樣不進工作區、
  不同步到 Relay、不匯出、MCP 讀不到。所以同步協定、blob 回收、E2EE、匯出格式都不用動，Relay 也不會存到別人有版權的書。
  書目資料（`books`：書名、作者、封面、讀到哪）和檔案本體（`files`）分開存，列書架時不用讀檔案。書架不分工作區。
- **書的 ID 是檔案內容的 SHA-256**：同一個檔案加兩次只有一本；在另一台電腦加同一個檔案，ID 一樣
  （之後筆記連回書裡的位置靠它認書，那台電腦沒有這本書時顯示「這本書不在這台裝置上」）。
- **頁面**：`:books`（書架）、`:book:<ID>`（閱讀頁），跟 `:tasks`、`:find` 一樣是特殊頁面（`isSpecialPage`），不是檔案樹的節點。
  Web 版沒有入口，這兩個路由也不顯示（`host.platform === 'desktop'`）。
- **EPUB**（`packages/media/src/epub.ts`）：整個檔案留在記憶體，要哪個檔才用 fflate 解哪個；讀 OPF（書名、作者、章節順序、封面）
  和目錄（EPUB 3 的 nav，沒有就用 NCX）。有 DRM 的（`META-INF/encryption.xml` 裡有字型混淆以外的加密）直接說打不開。
- **章節怎麼顯示**：一次一章，放在 `<iframe sandbox="allow-same-origin" srcdoc>`（沒有 `allow-scripts`，書裡的腳本跑不了）裡上下捲動。
  - 章節是 XHTML，照 XML 解析再搬進 HTML 文件序列化（HTML 解析器會把 `<title/>`、`<a id="x"/>` 讀錯）。
  - `<script>`、`<iframe>`、`on*` 屬性拿掉；圖片換成 `blob:`、樣式表（含 `@import`）整份貼進 `<style>`、
    字型換成 `data:`（App 的 CSP 的 font-src 沒有 `blob:`；超過 1.5 MB 的字型不放）。
  - 章節自己帶一份 CSP（`default-src 'none'`，只開 `blob:`／`data:` 的圖片和字型）：書裡寫的外部資源一律不連出去。
  - 同源，所以外面讀得到它的 DOM：記捲動位置、攔連結（書裡的連結換章，`http(s)` 交給系統瀏覽器；框架本身不會被導覽走，
    main process 的 `will-frame-navigate` 也會擋）、把按鍵轉一份給 App（不然焦點在書裡時 Ctrl+K 這些沒反應）。
  - 閱讀器的樣式接在書的樣式後面：字體大小（`html` 的 `font-size`，70–220%，記在這台裝置）、欄寬、跟著 App 的深淺色
    （深色時蓋掉書自己指定的文字和背景顏色）。直排的書先一律橫排顯示。
- **讀到哪**：第幾章 + 那一章捲到多少（0–1），捲動停下半秒、換章、離開時寫回 `books`；整本的進度 =（章 + 比例）／章數。

- **PDF**（`packages/media/src/pdf.ts`，pdf.js）：加入時看檔案開頭是不是 `%PDF-` 分辨格式；封面是第一頁縮圖。
  - 解析在 pdf.js 的 worker（跟 App 同來源的檔案），畫在主執行緒的 canvas，上面疊 pdf.js 的文字圖層（透明的字，可以選取）。
    PDF 裡的 JavaScript 不執行、表單不畫。
  - pdf.js 附的字元對照表（CMap，沒有內嵌字型的中日韓 PDF 要用）、標準字型、JBIG2／JPEG 2000 解碼器（wasm，掃描版常見）、
    色彩描述檔：桌面版建置時複製到 `pdfjs/`（`electron.vite.config.ts` 的 `pdfAssets`），由主執行緒用 XHR 讀
    （`useWorkerFetch: false`；`file://` 下 fetch 讀不到）。桌面版的 CSP 因此多了 `'wasm-unsafe-eval'`（Web 版本來就有）。
  - 閱讀器整本上下捲動，但只放畫面上和前後各一頁（離開就取消、丟掉 canvas）；版面是算出來的
    （先假設每頁跟第一頁一樣大，背景讀完整本再修正），所以幾百頁也不會一次全畫。
  - 位置沿用同一個結構：`index` 是第幾頁、`fraction` 是那一頁捲到多少。縮放 50–300%（100% = 頁面跟閱讀區一樣寬，最寬 900px），記在這台裝置。
  - 標題欄位是轉檔軟體填的（`Microsoft Word - ….doc`、`untitled`）就不用，顯示檔名。

- **問 AI**（`book-notes.ts` 的 `useReader`、`askAboutBook`）：打開的閱讀器把自己登記在 `useReader`（哪本書、怎麼讀出「正在讀的部分」）。
  AI 面板的「頁面」分頁看到有書開著，就把書當成目前的頁面（`PageContext.kind = 'book'`，對話的 key 是 `:book:<ID>`）：
  送出時附上 EPUB 的這一章、PDF 的這一頁和前後幾頁的文字（掃描版沒有文字，就跟模型說只能看截圖）。
  閱讀器要問問題時（選取的文字、截圖）不直接碰面板的狀態，而是放進 `useReader.ask`，面板拿走放進輸入框。
  桌面版的閱讀器另外登記 `useReader.capture`（用 `Host.capturePage` 擷取整個閱讀區）：面板輸入框旁的相機按鈕用它附上目前的畫面；
  送出時正在看的那一頁沒有文字（`ReadingPart.noTextHere`）、使用者也沒附圖，就自動附一張（`viewWhenNoText`）。
  預設還是送文字：比較省、涵蓋前後幾頁，而且不是每個模型都看得懂圖。
- **讀書筆記**：每本書一篇普通的筆記（第一次摘錄時建立，標題是書名；哪一篇記在這台裝置的 localStorage，沒記到就找同名的筆記）。
  摘錄是一段引文加一行 `— [書名 · 章／頁](book:<ID 前 40 碼>#i=<章或頁>&f=<比例>)`：就是一般的 Markdown 連結，
  `onOpenLink` 看到 `book:` 就打開那本書、捲到那個位置（Web 版、沒有那本書的裝置顯示說明）。
  ID 只放前 40 碼：內容裡剛好 64 個十六進位字元的字串會被 blob 回收（`gc.rs`）當成附件 ID。
- **標示並截圖**（`components/BookAnnotate.tsx`）：標示是蓋在閱讀區上面的一層 SVG，不寫回書裡、也不另外存；
  完成時先把工具列藏起來，再請 main process 用 `webContents.capturePage` 擷取那一塊畫面（`Host.capturePage`，只有桌面版有）。
  用視窗截圖是因為 EPUB 的章節在 iframe 裡，renderer 自己沒辦法把它畫成圖；也因此 EPUB（會重排）和 PDF 用同一套，看到什麼就存什麼。
  存進筆記的是一般的圖片（`putBlob`，照附件同步），下面附那一塊的文字（圖片裡的字搜尋不到：EPUB 逐個文字節點看有沒有落在框裡，
  PDF 看文字圖層）和同樣的 `book:` 連結。

還沒做的：EPUB 的直排、分頁（現在是整章捲動）、書內搜尋；PDF 裡的連結、雙頁並排；只同步讀到哪（不同步書檔）。

## 4. 本地儲存

| 平台 | 儲存 |
|---|---|
| 桌面（Electron） | SQLite（Rust 端） |
| 手機（Capacitor） | SQLite（Rust 端，原生）。**不要用 IndexedDB**，iOS 可能會清掉 |
| Web | IndexedDB / OPFS（由 wasm 端提供） |

存放內容：update log 加定期合併的快照、blob 快取、搜尋索引、同步狀態。

## 4.1 磁碟格式與 Markdown 鏡像（決定：方案 B）
- SQLite 是正本（CRDT 的 update log + 快照）。
- 桌面版另外**持續鏡像一份唯讀的 `.md` 資料夾**，格式跟匯出一樣，每次修改後過一小段時間就寫出。外部工具（其他編輯器、git、grep）讀得到。
- 外部對鏡像資料夾的修改**不會被讀回來**。雙向同步跟 GitHub 雙向同步一起做（v2）。
- 時程：P0 先做手動匯出和匯入；鏡像放 P1。
- 實作備註（P1，2026-11-30）：`packages/host-electron/src/mirror.ts`。用匯出的結果比對磁碟上的內容，只寫有變的檔案（先寫暫存檔再改名）；asset 檔名就是雜湊，已經有就跳過；`.share-doc/mirror.json` 記錄寫過的檔案，只刪除這些。目前每次都匯出整個工作區（個人規模夠快），之後可以改成只匯出 dirty 的文件。

## 4.2 全文搜尋（決定：在 Rust 裡自己做 n-gram 索引）
- 放在 `crates/core/search`。桌面版和 Web 版用同一份程式碼，行為一致。
- 分詞：CJK 字元切成 bigram（必要時加上單字）；拉丁文字依單字切開、轉小寫，並做 prefix 比對。
- 索引存放：透過 storage 介面，桌面版存 SQLite 的資料表，Web 版存 IndexedDB。
- 每份文件修改後只更新它自己的索引；查詢時再用原文確認，排除 n-gram 誤判的結果。
- 之後 E2EE 版的搜尋也在客戶端，可以直接沿用。
- 實作備註（M5）：索引放在記憶體，第一次搜尋時建立，之後只重新索引有變動的文件（workspace 記錄被修改過的文件 ID）。
- 索引存起來（v0.24）：桌面版存在 SQLite 的 `search_index` 資料表，Web 版存在 IndexedDB 的 `meta`（key `search-index`）。
  內容是每個項目的標題、正文、資料列屬於哪個資料庫，加上「存的時候每份文件的指紋」；n-gram 在載入時重新切（很快），格式改了就加 `SAVED_VERSION`，舊的丟掉重建。
  - 指紋：桌面版用 SQLite 的修改計數（`doc_revs`，寫 update 或快照時在同一個 transaction 裡加一），不用把文件讀出來就知道改過沒有；
    Web 版的文件開啟時本來就都在記憶體，用內容摘要（state vector + delete set，排序過，跟載入順序無關；只刪字也會變）。
  - 下次第一次搜尋時：指紋不一樣的文件才重建。檔案樹改了（改名、搬移）只換標題，沿用存下來的正文；資料庫和它的資料列都沒改就不算 snapshot。
  - 什麼時候存：索引建過、而且有變的話，每分鐘一次，加上換工作區、關閉 App（Web 版是分頁關掉或切到背景）。
    沒存到就關掉也沒關係：存下來的索引和指紋是同一個時間點的，之後改的文件指紋不同，會重建。
    Web 版同一個工作區開在好幾個分頁時誰存都可以，每一份都是自己一致的。
- 索引範圍：筆記（標題 + 正文）、資料庫標題、資料列（標題、文字和選項欄位、正文）。垃圾桶裡的項目在查詢時排除。
- 排序（BM25F）：索引記每個 token 在標題、內文各出現幾次，和每份文件的長度；標題權重是內文的 4 倍。
  查詢的 token 只要有一個命中就是候選（所以可以打一整句話），分數不到最高分 25% 的不列；
  空白分隔的每個詞都原樣出現的（以前的 AND 結果）加一個固定的分數，一定排在只符合一部分的前面。
  比對是字面的，沒有同義詞。之後要加向量檢索時，兩邊各出一份排名再合併（RRF），這裡的排序不用改。
- 片段：取命中的 token 種類最多、最少見的那一段。資料列另外記每個欄位的名稱和文字，片段會標出是哪個欄位命中。
  每筆結果帶 `terms`（命中的字），畫面上用它標示（重疊的 bigram 合併成一段，`packages/app-shell/src/search-marks.ts`）。

### 4.2.1 尋找與問答頁（`:find`）
- 專門的頁面（`packages/app-shell/src/components/FindPage.tsx`，跟「我的任務」一樣是 `:` 開頭的頁面 ID，不是檔案樹的節點）。
  打字時用同一個 `host.search()` 列出結果；按 Enter 才問 AI（`packages/app-shell/src/ai/ask.ts`）。
- 問答流程：先用問題本身搜一次，把結果和前 3 筆的內容（每筆最多 4000 字）放進第一則訊息；
  模型有兩個工具：`search_workspace`（換關鍵字再搜）、`read_workspace_page`（用搜尋結果的 id 讀整頁或整列）。
  搜尋是字面比對，同義詞靠模型換說法補；工具輪數上限沿用 `MAX_TOOL_ROUNDS`。伺服器不接受工具時不帶工具再問一次，照已經附上的內容回答。
- 來源：每筆搜尋結果附 `[[標題]]`／`[[資料庫/列]]`，要求模型在回答裡照抄；點了用 `openWikiLink` 打開（唯讀模式：模型寫了不存在的標題不會建立新筆記）。
- 不留存、不同步：狀態在記憶體（`useAsk`），一次一個問題。之後加向量檢索時只要換掉（或合併）`host.search()` 的排名，這一層不用改。

## 4.3 `[[連結]]`（2026-12-01）
- 語法：`[[目標]]`、`[[目標|顯示文字]]`、`[[目標#片段]]`。目標是筆記或資料庫的標題，或 `資料庫/列`。
  規則在 Rust（`crates/core/src/links.rs`，反向連結索引）和 TS（`packages/model/src/links.ts`，UI 解析和改寫）各一份，要保持一致。
- 解析順序：整個目標（含 `#`）跟標題完全相同的筆記或資料庫 → 去掉 `#片段` 後的標題 → `資料庫/列`
  （資料庫標題本身可能有 `/`，每個 `/` 都試）。同名時取最早建立的節點、排在最前面的列。
- 反向連結索引把 `[[筆記#片段]]` 同時記在「筆記」和「筆記#片段」底下，所以標題有 `#` 的筆記（「C#」）也找得到。
- 改名時改寫連結（`packages/app-shell/src/link-maintenance.tsx`）：只處理這台裝置的改名（同步來的由改名的那台處理），
  等輸入框失去焦點、頁面關閉或停止編輯 5 秒才改寫，用反向連結索引找出要改的文件，只動目標那一段文字。
  舊名被同名的蓋掉、或新名會被同名的蓋掉時不改。

## 4.4 版本歷史（v0.27，2026-12-02）
- 範圍：筆記和資料列的**正文**（`body`）。標題、屬性、資料庫的欄位和列不在版本歷史裡。
- **每台裝置各自保存，不同步**：跟著本地資料走（桌面版 SQLite 的 `versions` 資料表，Web 版 IndexedDB 的 `versions`）。
  理由：E2EE 的工作區 Relay 看不到內容，做不出伺服器端的歷史；本地優先，離線也看得到；也不會讓 CRDT 文件變大（不用關掉 Yjs 的 GC）。
  代價是換裝置看不到原本那台的歷史；同步收到別人的修改時，這台裝置一樣會存版本，所以多人共編時每台都有完整的時間線。
- 存的是當時的 Markdown 原文（不是 CRDT 快照），還原時用行為單位的差異（`packages/model/src/text-diff.ts`）只改有差的行，
  當成一般的修改送出去（會同步、別人同時打的字不會被蓋掉）。還原前先把目前的內容存成一個「還原前」的版本。
- 什麼時候存（`crates/core/src/history.rs`，桌面版和 Web 版共用）：每一段編輯**開始前**存下修改前的正文。
  一段 = 這份文件的修改之間沒停超過 5 分鐘，最長 30 分鐘；剛打開 App 後第一次修改也算新的一段；本機和同步收到的修改都算。
  正文沒變（只改屬性）、跟最新的版本一樣、或是空的就不存。另外可以手動存（`manual`，可以命名）。
  - 觸發點在 `Workspace::apply_update`：套用前判斷要不要存、讀出正文，套用後確認正文真的變了才存。Relay 不開（`enable_history` 只有 napi 和 wasm 會叫）。
  - Web 版的 wasm 用 NullStore，新的版本放在待取清單，JS 在每次把 update 寫進 IndexedDB 後拿走（`takeNewVersions`），
    跟那份文件最新的版本比對後才存，再套用保留規則（`historyPrunePlan`，同一套 Rust 規則）。
    別的分頁送來的修改、合併快照時重新套用的 update 用 `applyUpdateQuiet`：只記下「剛改過」，不存版本（那個分頁自己存）。
- 保留規則：手動存的、取了名字的一直留著；其他的一天內全留，一週內每小時留最新的一個，90 天內每天一個，再更早每週一個，每份文件最多 300 個。
- UI：頁面標題列的「版本歷史」（資料列在正文上方）。列表、看內容、跟目前的內容比較差異、還原、命名、刪除、手動存。只能檢視的人可以看、可以存，不能還原。

## 4.5 留言和通知（v0.37 起，2026-12-02）

### 留言（存在頁面自己的文件裡）
- 筆記和資料列的正文可以留言（HTML 頁面、資料庫本身沒有）。留言存在**那一頁的 Y.Doc** 的 `comments: Y.Map<討論串 ID, Y.Map>`，
  跟正文一起同步、一起加密（E2EE 不用另外處理），單篇分享的訪客也看得到。
  - 討論串：`quote`（留言當時選取的原文）、`start` / `end`（`Y.RelativePosition` 編碼後的位元組，正文被別人改了也跟著移動；
    `start` 往右黏、`end` 往左黏，在選取範圍的邊緣打字不會被算進去）、`created`、`resolved`（`{ by, at }` 或 null）、
    `messages: Y.Array<{ id, author: { id, name }, text, at, edited? }>`（改一則 = 同一個位置刪掉再插入）。
  - `author.id` 是 Relay 帳號的 ID（沒有帳號是空字串，只看名稱）；名稱存下當時的顯示名稱，改名不回頭改舊留言。
  - 選取的原文被整段刪掉時（`start` 追上 `end`），討論串還在，顯示成「原文已刪除」並附上 `quote`。
  - 程式在 `packages/model/src/comments.ts`，App 和 MCP 共用。
- 權限：**能編輯那一頁的人才能留言**（Relay 的權限是以文件為單位，只能檢視的人寫不進那份文件）。
  只能檢視的人看得到留言。以後要「可以留言、不能改正文」的角色，得把留言拆成另一份文件，留到以後。
- 顯示：編輯器（原始碼、混合、分割左邊）把有留言的範圍標上底色，點了打開那個討論串；預覽（含分割右邊）把有留言的區塊標上左邊的色條。
  已解決的不標。頁面右邊的留言面板（資料列在正文下面）列出討論串，依在正文裡的位置排序；已解決的收在最後。
- 新增：選取文字後浮出的工具列的「留言」按鈕（每種編輯模式、資料列正文都有，見 CLAUDE.md 的模式一致）。
- 匯出、鏡像資料夾、GitHub 匯出（v0.44 起）：每一頁一個 `.share-doc/comments/<頁面 ID>.json`，見 8.1。還不在版本歷史裡。

### 通知（存在 Workspace Doc）
- E2EE 下 Relay 看不到留言內容，所以通知由**寫留言的那個客戶端**產生：在 Workspace Doc 的 `activity: Y.Array` 加一筆
  `{ id, kind, docId, threadId, messageId, author, to: 使用者 ID[], at, excerpt }`，跟檔案樹一起同步、一起加密。
  - `to`：被 `@` 提到的人、這個討論串之前留過言的人（不含自己）。只有登入 Relay、有帳號 ID 的人才收得到通知。
  - 已讀：`activityRead: Y.Map<使用者 ID, Y.Map<通知 ID, 時間>>`，同一個帳號的每台裝置一起已讀。
  - 只留最近 90 天、最多 1000 筆；有編輯權限的客戶端打開工作區時清掉舊的（多台同時清也沒關係，CRDT 刪除不會衝突）。
- 訪客（單篇分享）沒有 Workspace Doc，寫的留言不會產生通知；只能檢視的成員本來就不能留言。
- UI：側欄的通知按鈕和未讀數量，點開是收件匣，點一則打開那一頁和那個討論串。只有 App 內的通知，不寄信（以後可以讓 Relay 寄「有新通知」，不含內容）。

## 4.6 指派、日期提醒、我的任務（v0.40，2026-12-03）

- **人員連到帳號**：人員清單（Workspace Doc 的 `people`）多一個選填的 `account`（Relay 帳號 ID）。person 欄位存的還是人員 ID，
  人員和帳號的對應是另外一層，所以沒有帳號的工作區、改名都不受影響。連帳號的方式：
  - 選人時從「工作區成員」挑（`personForMember`）：已經連到這個帳號的人員 → 同名、還沒連帳號的人員（順便連上）→ 新增一個。
  - 「我的任務」頁選「我是」哪位人員：有帳號、能寫 Workspace Doc 就連到自己的帳號（取消原本連到自己的）；不然只記在這台裝置（localStorage）。
- **指派通知**：在 `activity` 加一筆 `kind: 'assign'`（`docId` 是資料列、`dbId`、`prop` 是欄位名稱），`to` 是新加的人員連到的帳號（不含自己）。
  跟留言一樣由修改的那個客戶端寫：資料庫頁用 `watchAssignments` 監看資料庫 Doc 的**本地**交易（`transaction.local`，同步來的不算），
  所以改儲存格、看板拖曳、在看板某欄新增、復原 / 重做都會通知；MCP 在 `add_row` / `update_row` 比對修改前後。
  舊版客戶端不認得 `assign`，會當成回覆顯示（點了一樣打開那一列）。
- **完成**：資料庫的第一個核取方塊欄位當作「完成」；沒有核取方塊欄位的資料庫，資料列一直算沒完成（「我的任務」也不能打勾）。
- **日期提醒不存**：到期時不一定有人在線上寫通知，E2EE 下 Relay 也看不到日期，所以每個客戶端自己從資料算（`dueReminders`）：
  指派給我、沒完成的資料列，任何日期欄位是明天、今天或過期 7 天以內，就有一則提醒。ID 固定是 `due:<資料列>:<欄位>:<日期>`，
  已讀照樣記在 `activityRead`（跨裝置），改了日期就是新的一則；這種已讀紀錄超過 90 天清掉。
  側欄的通知按鈕為了算提醒，會一直開著所有資料庫的 Doc（不含資料列正文）。
- **「我」**：通知的使用者 ID 是 Relay 帳號；沒有帳號時用這台裝置選的人員（`person:<人員 ID>`），所以沒有同步的工作區也有日期提醒。
- **正文的待辦**：`- [ ]`（也認 `*`、`+`、`1.`、`1)`）由 Rust 的搜尋索引在更新時一起解析快取（`crates/core/src/tasks.rs`，跟反向連結一樣），
  `Host.openTasks()` 回傳整行原文和內容；資料列的索引內文第一行是欄位文字（改成固定一行，`SAVED_VERSION = 3`）。
  「我的任務」預設只列 `@` 到我的名字（人員名稱、帳號名稱）的；打勾時打開那份文件，用整行內容找回那一行改成 `[x]`（先找整行一樣的，再找內容一樣的）。
- 「我的任務」頁的網址是 `#/<工作區>/:tasks`（`:` 不會出現在節點 ID 裡）。

## 4.7 標籤、AI 連線、自動分類（2026-12-04）

規格：[settings-and-ai-spec.md](settings-and-ai-spec.md)。

- **標籤**：清單在 Workspace Doc 的 `labels`（`name`、`description`、`color`、`order`、`auto`）；筆記貼了哪些放在檔案樹節點上
  （`label:<標籤 ID>` = `'user' | 'auto'`，另有 `suggest:<ID>`、`dismiss:<ID>`、`classified`），不用打開筆記本身的文件就讀得到。
  用扁平的鍵、不用巢狀的 Y.Map：兩個人同時第一次幫同一篇貼標籤時，各自建立的巢狀 Y.Map 只會留下一個。
  刪掉的標籤在讀取時忽略（跟人員一樣）。匯出放在 manifest（第 5 版）；`suggest:`、`dismiss:`、`classified` 不匯出。
  TS 在 `packages/model/src/labels.ts`，Rust 在 `crates/core/src/labels.rs`。
- **AI 連線**：設定（協定、Base URL、模型）存在這台裝置的 localStorage（`sd:ai`），key 由 Host 保管
  （`Host.aiSaveConnection` / `aiConnection` / `aiForget` / `aiRequest`；桌面版放在 SecretStore、從 main process 送出，
  Web 版用 WebCrypto 加密放 IndexedDB、從瀏覽器送出）。UI 只說「打哪個網址、key 怎麼放（Bearer／x-api-key）」，Host 放進標頭，所以 renderer 拿不到 key。
  每組連線綁定儲存時 Base URL 的來源：請求只能送到那個來源（不然桌面版的 main process 會變成能打任意網址的代理、key 也可能被送到別處），
  不跟隨轉址；換到別的來源時舊的 key 會被丟掉。
  三種協定的格式在 `packages/app-shell/src/ai/protocols.ts`。
- **自動分類**：`packages/app-shell/src/ai/classify.ts`。開關和門檻在 Workspace Doc 的 `classify`（所有成員共用）。
  筆記頁聽正文的**本地**交易，停止輸入 30 秒後送一題單選題給 Jev（每個參加的標籤一項＋「都不符合」），
  結果用 `applyClassification` 寫回：信心 ≥ 門檻直接貼、低於當建議；拿掉過的不再貼。
  送之前比對 `classified` 的正文雜湊、模型版本、標籤清單版本，一樣就不送（多個成員都有 key 時不重複送）；
  同一篇正在送時回報 `busy`，呼叫端稍後再試，最新的內容才不會漏掉。

## 4.8 AI 助理（v0.47，對話留存 v0.48，2026-12-04）

用 4.7 的生成模型連線做問答，回答是串流的。

- **串流**：`Host.aiStream(req, onChunk, signal)`，規則跟 `aiRequest` 一樣（key 只在 Host、只送到儲存的來源、不跟隨轉址），
  共用的實作是 host-api 的 `performAiStream`。逾時算的是「多久沒收到東西」，不是整個回應的時間。
  Web 版直接用 fetch 的串流。桌面版從 main process 送：renderer 自己取一個 id 呼叫 `aiStream`，main 把每一段用 `sd:ai-stream`
  送回**發出請求的那個視窗**，最後送 null；`aiStreamCancel` 中止，視窗關掉時它的串流全部中止（`createAiStreams`，在 host-electron 的 bridge.ts）。
  Host 只傳原始文字；SSE 在 UI 端解析（`createStreamParser`，OpenAI 相容和 Anthropic 相容各一種寫法），所以 Host 不用懂協定。
- **頁面內容**（`packages/app-shell/src/ai/context.ts`）：送出問題的當下才讀，放進系統提示的 `<page>` 裡並註明是資料不是指令。
  筆記是正文、HTML 頁面是原始碼、資料庫是欄位說明＋Markdown 表格（計算型欄位和排序用 `queryView` 的結果），點開的資料列另外放在最前面。
  最多 100,000 字元，超過就截斷並在畫面上提示。
- **對話**（`ai/chat.ts`，規格見 `docs/ai-chat-spec.md`）：每段對話是一個 `Conversation`（工作區、`scope` 是 `global` 或 `page`、
  頁面的節點 ID、標題、時間、回合）。全域對話不屬於任何頁面（側邊面板的「全域」分頁、懸浮視窗），頁面對話屬於某一頁（「頁面」分頁）；
  每個工作區各自一份。使用者的回合記著送出時附了哪一頁（`attached`，存當時的標題）。
  - **留存**：只存在這台裝置的 IndexedDB（`sd-ai-chat`，索引 `workspace`、`[workspace, scope, page]`），桌面版和 Web 版同一份程式碼，
    不經過 Host；不同步、不匯出、不進鏡像和 GitHub、MCP 和全文搜尋都看不到（對話裡有頁面內容）。存取包在 `ChatStore` 後面，測試用記憶體的實作。
  - **寫入**：空的對話不存；送出時寫一次（使用者的回合）、回答結束（完成、停止、失敗）再寫一次，串流中不寫。
    讀進來時 `streaming` 的回合當成 `stopped`（回答到一半 App 被關掉）。多個視窗共用同一個 IndexedDB，寫入後用 `BroadcastChannel` 通知重讀；
    同一段兩邊同時寫，後寫的蓋掉先寫的。
  - **目前顯示哪一段**：用「位置」（`ChatSlot`：全域、某一頁、懸浮視窗）記，`null` 是空的新對話，沒有值是最近更新的那段。
    回答跟著對話 ID 跑，切換對話、分頁、文章、關掉面板都不會停；同一段一次只跑一個回答。
  - **刪除**：先從畫面拿掉，5 秒內可以復原，時間到（或關掉視窗）才從 IndexedDB 刪。刪除或離開工作區並刪除本機資料時一起刪掉那個工作區的對話；
    設定「這台裝置 › AI」可以刪除全部。永久刪除的頁面：打開工作區、檔案樹完整之後（沒有同步，或連上了而且不是訪客）掃一次，
    頁面對話的頁面不在檔案樹（包括垃圾桶）裡就刪（`purgePageChats`），之後檔案樹變了再掃。
  - 每次送出都帶完整的歷史（API 沒有狀態）；失敗、沒有內容的回合不送。
- **網路搜尋**（v0.49，規格見 settings-and-ai-spec.md §2.4）：設定裡開了、目前的引擎儲存了連線時，請求帶 `web_search` 工具。
  `client.ts` 的 `chatWithTools` 跑工具呼叫的迴圈（串流 → 模型要求的工具 → 執行 → 結果交回 → 下一輪，最多 5 輪）；
  協定的差別（`tools` 的格式、串流裡拼工具呼叫、工具結果的訊息）在 `protocols.ts`，各家搜尋引擎的請求和解析在 `search.ts`。
  搜尋也經過 `Host.aiRequest`，每個引擎是一組自己的連線（`AiSlot` 的 `search-*`），key 一樣只在 Host。
- **畫面**（`components/AiChat.tsx`）：側邊面板 `AiPanel` 掛在主畫面右邊（Shell），所以筆記、HTML、資料庫都一樣，跟編輯模式無關；
  上面是「全域／頁面」分頁和目前這段的標題（點開是列表：切換、重新命名、刪除）。
  懸浮視窗 `AiQuick` 由快速切換的快捷鍵連按兩次打開（處理在 QuickSwitcher，快捷鍵表用 `repeat: 2` 表示），每次打開是新的全域對話
  （2 分鐘內再打開回到剛剛那段），「停靠到側邊」在「全域」分頁接著同一段。
  回答用預覽的 Markdown 渲染（不允許原始 HTML、不載入圖片：模型的輸出不能拿來把內容帶到外面）。

## 4.9 複習（間隔重複，v0.67，2026-12-09）

目的：讀過、記下來的東西過一陣子會忘。把筆記裡要記的東西變成卡片，在快忘記的時候拿出來複習。

**記憶法的取捨**（當時整理的）：

| 方法 | 做什麼 | 這裡怎麼用 |
|---|---|---|
| 遺忘曲線（Ebbinghaus） | 不複習會越忘越多，一開始掉最快；每複習一次曲線變平 | 排程的依據，複習頁把它畫出來 |
| 間隔重複 | 在快忘記時複習，間隔越拉越長 | 核心機制 |
| 主動回想（測驗效應） | 先自己想再看答案，比重讀有效 | 問答、挖空卡片先蓋住答案 |
| Leitner 盒子 | 答對往下一盒（間隔加倍），答錯回第一盒 | 沒用：最簡單但效率最差 |
| SM-2（SuperMemo、舊版 Anki） | 間隔 × 難易係數 | 沒用：答錯後係數一路掉（ease hell），沒有回想機率可以顯示 |
| FSRS（Anki 23.10 起內建） | 每張卡片估穩定度和難度，直接算回想機率掉到目標的那一天 | **用這個**：同樣的保留率複習次數比 SM-2 少，也畫得出遺忘曲線 |
| 漸進閱讀（SuperMemo）、Readwise 每日回顧 | 讀到的段落排進複習 | 書的摘錄自動變成卡片 |
| 記憶宮殿、諧音、圖像聯想、費曼技巧、交錯練習 | 怎麼把東西編碼進去 | 是使用者做卡片時的技巧，工具幫不上忙（複習頁的說明提到「用自己的話寫、一張只問一件事」） |

**卡片就是正文**（`packages/model/src/cards.ts`，編輯器、複習頁共用；不依賴 Yjs，editor 套件用 `@share-doc/model/cards`）：

- 問答：一行 `問題 :: 答案`（`::` 兩邊要有空白）。清單、待辦、引文、標題裡都可以。
- 挖空：一行裡的 `{{答案}}`（也認 Anki 的 `{{c1::答案}}`）。一行一張，這一行的空一起蓋住。
- 摘錄：「摘錄到筆記」寫的引文（最後一行 `> — [位置](book:…)`，3.7）自動算一張，複習時是重讀，背面是書裡的位置。只有截圖沒有文字的不算。
- 程式碼區塊、行內程式碼、表格裡的不算；同一行有 `::` 又有 `{{}}` 是問答。
- 沒有另外存卡片 ID、正文裡也不放排程資料：ID 是「文件 ID + 種類 + 問題文字」的雜湊（`cardKey`，空白的差異不算）。
  改答案進度還在；改問題、把卡片搬到別頁就是新的卡片（舊的進度留在 Workspace Doc 裡沒人用）。同一頁問題一樣的只算第一張。
- 顯示：混合模式標出 `::` 和答案、挖空加底色（游標不在那一行時藏起 `{{ }}`）；預覽是 `.sd-card-sep`、`.sd-cloze`。`/` 選單有「問答卡片」「挖空卡片」。

**找卡片**：Rust 的搜尋索引更新時順便記下「正文裡（程式碼區塊以外）有沒有出現 ` :: `、`{{…}}`、`](book:`」（`crates/core/src/cards.rs`，
只是初步篩選，只能多不能少），`Host.cardPages()` 回傳這些筆記和資料列的正文，UI 再用 `parseCards` 解析。
語法只有 TS 一份，沒有卡片的頁面不用讀出來。索引的格式沒變（記號是載入時重算的）。

**排程**（`packages/model/src/review.ts`）：FSRS-6（`ts-fsrs`，預設參數，目標保留率 90%，不加隨機）。

- 每張卡片的狀態：到期時間、穩定度（幾天後回想機率掉到 90%）、難度、上次複習、次數、忘記次數、這次的間隔。
- 以天為單位：沒有「10 分鐘後再來」的學習步驟，最短一天。答「忘了」的卡片由複習頁在同一輪後面再出現一次（只是再看，不再記錄）。
- 到期：到期日是今天或更早（不分時間）。一輪的順序是到期的（回想機率低的在前）再新的（照筆記的順序）；一天最多開始 20 張新卡片（`NEW_PER_DAY`，還不能設定）。
- 回想機率 `R(t, S) = (1 + f·t/S)^d`（`d = -w20`、`f = 0.9^(1/d) − 1`），複習頁的遺忘曲線是所有複習過的卡片的平均。

**進度存在 Workspace Doc**，跟檔案樹一起同步、一起加密，每個人各自一份：

```text
reviewCards: Y.Map<"<使用者>/<卡片>", [到期, 穩定度, 難度, 上次, 次數, 忘記次數, 間隔]>
reviewDays:  Y.Map<"<使用者>/<日期>/<裝置>", [複習次數, 記得的次數]>
```

- 用一層的 Y.Map 加前綴，不是每個人一個巢狀的 Y.Map：兩台裝置同時第一次寫，巢狀的會有一邊整個被蓋掉。
- 每天的次數依裝置分開記、讀的時候加起來：同一個數字兩台裝置各自加一會少算。裝置代號是 localStorage 的隨機字串。
- 使用者 ID 是 Relay 帳號；沒有帳號是 `local`。這台裝置用 `local` 寫過（localStorage 記著），之後登入了就把 `local` 的搬到帳號底下（`adoptReviews`）。
- 只能檢視的成員、訪客寫不進 Workspace Doc：進度放在只存在那台裝置的 Y.Doc（localStorage 的 `sd:review:<工作區>`），畫面上會說明。
- 不存每一次複習的紀錄（只有每張卡片的現況和每天的次數），所以之後要用自己的紀錄調 FSRS 參數的話得另外開始記。
- 不在匯出、鏡像資料夾、GitHub 匯出裡（卡片本身在，因為就是正文）；MCP 不讀寫進度，只在說明裡告訴模型卡片的語法。

**畫面**（`components/ReviewPage.tsx`，網址 `#/<工作區>/:review`，入口在側欄底部和指令面板）：今天要複習幾張、連續天數、30 天保留率、卡片數；
接下來 14 天每天到期幾張、遺忘曲線、最近 12 週每天複習幾次、熟悉的程度（還沒看過／學習中／間隔 21 天以上算熟了）、卡片在哪些頁面。
「開始複習」在同一頁翻卡：Space 顯示答案，1–4 評分（按鈕上寫各會排到幾天後），Esc 結束。圖表顏色見 `preview.css` 的 `.sd-review`。

**用 AI 出卡片**（v0.68，`ai/cards.ts`、`components/CardsDialog.tsx`）：把選取的文字（最多 12,000 字元）交給生成模型（`generate`，不是串流），
提示裡說明語法、要求一行一張；回答只留 `lineCard` 認得的行（去掉編號、清單符號，其他全部丟掉，最多 20 張），所以模型寫了別的東西也進不了筆記。
對話框列出來可以改、可以刪，確定才寫：編輯器的入口是選取工具列（`layoutToolbar` 的 `cards`，加在 `editing`，所有編輯器都有），寫在選取那一段的下一行（清單）；
閱讀器的入口在選取列，寫到讀書筆記最後面並附上連回書裡的連結。AI 面板的系統提示也帶著語法（`CARD_SYNTAX_NOTE`）。
「開始使用」裡的示範寫在行內程式碼裡，本身不算卡片。

還沒做的：每天新卡片的上限和目標保留率不能設定；不能只複習某一頁或某個標籤；卡片不能暫停、重設；挖空不能一個空一張；
沒有到期提醒（通知收件匣、系統通知）；側欄的按鈕沒有顯示到期幾張；刪掉的卡片的進度不會清；不能匯入 Anki 的牌組。

## 5. 同步

- 協定：以 y-sync 為基礎（用 state vector 算出差異），走 WebSocket，另有 awareness（游標、在線狀態）。
- 所有訊息都包在 **payload envelope** 裡（有版本號，加密與否都用同一種格式）。
- 連線時協商協定版本，確保第三方伺服器能跟新版客戶端相容。
- 離線期間的修改，連線後自動合併。

### 5.1 UI 與 core 的雙文件模型
- Rust 端（yrs）的文件是正本，負責持久化、加密、同步。
- UI 端（Yjs）的文件只是給編輯器用的副本。兩邊透過 Host API 交換二進位 update。
- 要標記每筆 update 的來源，避免同一筆在兩邊之間來回傳。

### 5.2 實作備註（Relay 最小版本，2026-11-30）

協定在 `crates/core/src/sync.rs`，伺服器和客戶端共用：

```text
envelope："SD" | version: u8 | flags: u8 | kind: u8 | body（字串和位元組陣列都是 varint 長度 + 內容）
client → Hello { min, max, room }
client → Auth { token }                     server → Welcome { version } + Access { role, docs } 或 Error { code: version | room | hello | auth | forbidden }
client → Manifest [(docId, state vector)]  server → 每份文件 SyncStep2（client 缺的）+ SyncStep1（server 的 sv）；client 沒有的文件送完整狀態
client → SyncStep2（server 缺的）
雙方 → Update { docId, update }；server 寫進正本後轉播給同一個 room 的其他連線
```

- `flags` 的 bit 0 保留給 E2EE（目前收到就拒絕）；Hello 的格式永遠不變，用來協商版本。
- 傳輸層是 TS（`packages/sync-client`）：WebSocket、指數退避重新連線（最多 10 秒）、狀態（off / connecting / online / offline / error）。
  協定處理全部在 Rust：napi / wasm 只多了 `syncHello`、`syncManifest`、`syncReceive`、`syncEncodeUpdate` 四個函式。
- 桌面版的 SyncClient 跑在 main process（Node 內建的 WebSocket），Web 版跑在瀏覽器。
- 離線期間不排隊：下次連線時 Manifest 的 state vector 比對會補齊雙方缺的部分。

驗證雙文件模型（5.1）的結果：**不用改模型就能接上同步**。
- 遠端的 update 套用到 Rust 正本 → 透過既有的 `Host.onUpdate` 送到 UI → DocRegistry 用 `HOST_ORIGIN` 套用，不會再送回 Host，也就不會再送回 Relay。
- UI 的修改照舊經過 `pushUpdate` 進 Rust；Rust 套用成功後，SyncClient 把同一筆 update 原封不動送給 Relay。
- 要補的只有接線：桌面版 main process 原本沒有把 `emitUpdate` 轉給 renderer；Web 版的 `onUpdate` 原本是空的。
  Web 版收到的遠端 update 由 JS 寫進 IndexedDB（跟本地修改同一條路）。
- 搜尋索引、反向連結都靠 `apply_update` 標記 dirty，遠端修改不用另外處理。
- 同一個 `Workspace` 型別直接當伺服器的正本（SQLite store），伺服器端沒有另外的資料模型。

Blob（圖片、GIF）同步（2026-11-30）：
- 走 Relay 的 HTTP，跟 WebSocket 同一個埠：`GET /blob/{room}` 列出 ID、`PUT` / `GET /blob/{room}/{id}`（一次傳完最多 64MB）。有 CORS（Web 版）。
- 分段上傳（2026-12-01，可以續傳，單一 blob 最多 256MB）：`GET /blob/{room}/{id}/upload` 問已經收到多少；
  `PUT /blob/{room}/{id}/upload?offset=<已收到>&size=<總大小>` 傳下一段（每段最多 8MB，客戶端用 4MB）。
  都回 `{"offset","done"}`；offset 對不上、或同一個 blob 有別的請求正在寫，回 409 和目前的 offset，客戶端照著接。
  收完才驗證 SHA-256 並存進 room；暫存在 `<data>/uploads/`，一天沒動就刪。客戶端遇到舊版 Relay（404 / 405）改成一次傳完。
  ID 就是內容的 SHA-256，Relay 上傳時驗證、客戶端存進本地時再驗證一次；存在 room 的 SQLite（同一個 `Store`）。
- 客戶端（`packages/sync-client/src/blobs.ts`）：連上 Relay 時雙向補齊（本地有的上傳、Relay 有的下載，下載到本地之後離線也看得到）；
  貼上時同步上傳（最多等 10 秒，失敗就等下次補齊）；收到遠端修改後等 1.5 秒再補齊一次；本地沒有的 blob 按需下載。
  UI 找不到 blob 時不快取結果，背景重試約 1 分鐘（對方可能還在上傳）。
- Relay 用 Arc 的引用數決定能不能卸下 room：連線和 HTTP 請求各自拿著一份，避免同一個 room 出現兩份正本。

Awareness（共編游標、誰在看哪篇，2026-12-01）：
- 同步協定的 `Awareness` 訊息原本就有，Relay 不解讀、不保存，原樣轉播給同一個 room 的其他連線；`PROTOCOL_VERSION` 不變。
- payload 的格式由客戶端決定（`packages/host-api/src/presence.ts`，格式版本 `PRESENCE_FORMAT = 1`）：
  `[格式版本][旗標][文件 ID][y-protocols 的 awareness update]`，都用 lib0 的 varint / varString 編碼。認不得的格式版本直接忽略。
- 每篇打開的文件（筆記、資料列）一個 y-protocols `Awareness`，clientID 就是 UI 那份 Y.Doc 的 clientID；
  y-codemirror.next 用它畫別人的游標和選取範圍。收到的 update 只套用到同一個文件 ID 的 Awareness。
- Relay 沒有狀態，所以客戶端自己處理「後來的人看不到先在的人」：打開文件、重新連線時送出自己的狀態並帶 `ASK` 旗標，
  收到 `ASK` 的人重新設定自己的狀態（clock 加一，避免被當成舊狀態忽略）再送一次。
- 離開：關掉文件、換 workspace、`pagehide` 時送出「離開」；斷線時清掉別人的狀態。對方沒說再見就斷線時，靠 y-protocols 的 30 秒逾時。
- 名稱、顏色存在 localStorage（設定頁「共編」），每台裝置各自設定；沒有設定名稱時用 Relay 帳號的名稱。
- E2EE 時 awareness 也要加密（見第 6 節）。

帳號和權限（協定 v2，2026-12-01）：
- `PROTOCOL_VERSION = 2`、`MIN_PROTOCOL_VERSION = 2`：Hello 之後一定要送 `Auth { token }`；v1（沒有登入）的客戶端收到 `version` 錯誤。
- Relay 檢查 token 和權限後回 `Welcome`，接著送 `Access { role, docs }`（`docs` 是之後單篇權限用的，現在一律空 = 整個工作區）。
  權限改變（改角色）時再送一次 `Access`；被移除、登出、token 撤銷時送 `Error { forbidden | auth }` 並斷線。
  客戶端把 `auth`、`forbidden` 當成不重試的錯誤，角色放進 `SyncStatus.role`。
- viewer 送來的 `Update` / `SyncStep2` 不套用、不轉播，回 `Error { read-only }`。UI 也會先擋：編輯器唯讀、檔案樹和資料庫沒有修改的操作。
- 帳號存在 Relay 的 `<data>/accounts.sqlite`：密碼用 Argon2id；token 是 32 bytes 隨機值，資料庫只存 SHA-256。
  session 90 天沒用就失效；個人存取 token（給 MCP）不會自動失效，可以撤銷。登入失敗每分鐘每個 email + IP 最多 10 次。
- room 還沒有主人時，第一個連進來（或用 HTTP 存取）的登入使用者成為 owner（= 「開始同步」建立工作區；既有的資料也這樣認領）。
- 註冊：第一個人是管理員；預設只限邀請（`--registration open` 改成開放）。管理員的註冊邀請、工作區邀請都能用來註冊。
- HTTP API 在 `/api`（`crates/relay/src/api.rs`）：註冊、登入、登出、me、個人存取 token、工作區清單、成員、邀請。
  blob 的 HTTP 也要 `Authorization: Bearer`：讀要是成員，寫要 editor 以上。邀請連結是 `<relay>/invite/<code>`，瀏覽器打開會看到說明。
- 客戶端：token 只放在 Host 端（桌面版 main process 用 safeStorage 加密，Web 版 localStorage），依 Relay 的位址分開存；
  UI 透過 `Host.relayLogin / relayRegister / relayCall` 操作，拿不到 token。共用的實作在 `packages/sync-client/src/accounts.ts`。

單篇權限（2026-12-01）：
- `grants(room, doc, user, role)`：對檔案樹的節點（資料夾、資料庫、筆記）給某人 editor / viewer，只會「加」權限，沒有私人頁面。
  實際權限 = max(工作區角色, 這個節點和祖先上的 grant)；資料列的正文 Doc 跟著它的資料庫（`crates/relay/src/access.rs`）。
- 訪客（沒有工作區角色、只有 grant）：Relay **不送 Workspace Doc**（其他頁面的標題不會洩漏）。`Access { role: "", docs }` 列出能存取的
  每份文件和角色；Manifest 的回應、轉播（Update 和 awareness，awareness 從 payload 解析文件 ID）、收到的修改都依它過濾。
  側欄的頁面清單另外向 `GET /api/rooms/{room}/shared` 要（客戶端存在 localStorage，離線也看得到）。訪客不能新增、改名、搬移頁面。
- 檔案樹或分享的資料庫有修改時，每條連線重新計算：多了能看的文件就送完整內容，權限或標題變了就再送 Access（客戶端的 `accessRev` 加一，
  訪客據此重新抓清單）。什麼都看不到了（grant 全部收回）就送 `Error { forbidden }` 斷線。
- 權限從只能看變成可以寫時，Relay 對那些文件送 `SyncStep1`，讓客戶端補送之前被拒絕的修改；不補的話之後的修改會接不上（缺前面的 item）。
- 分享連結是 kind = `doc` 的邀請（不會過期，產生新的時舊的失效；只存雜湊，只有建立時看得到），接受後變成 grant，也能用來註冊。
- 只有工作區的 owner 能分享。客戶端 `SyncStatus` 多了 `guest`、`docs`、`accessRev`；`useReadOnly(docId)` 依單篇權限決定唯讀。

E2EE 見第 6 節。

Web 版同一個工作區開在好幾個分頁（v0.21，`packages/host-wasm/src/index.ts` 的 tabs）：
- 每個分頁有自己的 wasm 正本，共用同一份 IndexedDB。寫進 IndexedDB 的 update 用 `BroadcastChannel`（`<prefix>-ws-<id>`）告訴其他分頁，
  它們套用到自己的正本、轉給 UI（不再寫一次）。打開工作區前先開頻道，打開期間收到的先存著，打開後再套用，不會漏掉。
- 只有拿到 Web Lock（`<prefix>-leader-<id>`）的分頁連 Relay、清 blob、GitHub 自動推送。其他分頁的修改、游標、上傳圖片、
  缺的圖片、需要 E2EE session 的呼叫（訪客的頁面清單、分享連結的金鑰）都經過頻道交給它；它把遠端的修改、同步狀態、別人的游標廣播出去。
  領頭的分頁關掉時鎖會釋放，下一個分頁接手連線。
- 合併快照在同一個 readwrite transaction 裡先套用所有 update 再寫快照、刪 update（transaction 會排隊），別的分頁剛寫、
  還沒廣播到的 update 也會算進去。

## 6. E2EE

### 6.1 金鑰（2026-12-01 修訂）

演算法：對稱加密 XChaCha20-Poly1305；金鑰交換 X25519（sealed box）；簽章 Ed25519；衍生 HKDF-SHA256。
Rust 實作（`chacha20poly1305`、`x25519-dalek`、`ed25519-dalek`、`hkdf`），桌面版（napi）、Web 版（wasm）、Relay 共用。

- **帳號金鑰**：每個帳號一組 X25519（收金鑰用）+ Ed25519（簽章用），在客戶端產生；公鑰上傳到 Relay，私鑰不離開客戶端。
  第一次開啟或加入 E2EE 工作區時才產生。
- **恢復碼**：系統產生 24 個英文單字（BIP39 單字表，256 bits），請使用者抄下來。
  私鑰用恢復碼衍生的金鑰（HKDF；恢復碼本身熵夠高，不用 Argon2）加密後備份到 Relay。恢復碼和所有裝置都不見 = 資料救不回來。
- **新裝置**：輸入恢復碼；或由已經解鎖的裝置核准（v0.20）：新裝置產生臨時金鑰對，把公鑰交給 Relay（`POST /api/keys/requests`），
  兩邊都顯示從臨時公鑰算出的 6 位數驗證碼（SHA-256 取前 4 bytes 除以一百萬）。使用者確認一樣後，舊裝置把帳號私鑰 seal 給臨時公鑰
  （`PUT /api/keys/requests/{id}`），新裝置拿到（拿過一次就刪）、確認跟帳號目前的公鑰相符才存。Relay 換掉公鑰的話驗證碼會不一樣。
  請求 10 分鐘失效，同一個帳號最多 5 個還沒處理的。
- **工作區金鑰**（WK）：32 bytes 隨機值，有世代號；用每位成員的 X25519 公鑰各包一份，存在 Relay。
  補包給新成員時每一代都包（舊的紀錄、快照還是用舊的世代加密）；換金鑰時新的一代只包給剩下的人。
- **文件金鑰**（DK）= HKDF(WK, 文件 ID, 世代)。成員從 WK 算出來，不用另外存；
  訪客沒有 WK，只拿到分享給他的那幾份文件的 DK（用他的公鑰包好存在 Relay）。DK 外流不會洩漏 WK 和其他文件。
- **圖片金鑰**（實作時修改，2026-12-01）：金鑰 = HKDF(這一代的工作區金鑰, 明文的 blob ID)，正文的引用不用改（還是 `blob:<明文 ID>`），
  轉換時也不用改寫正文。Relay 上的 ID = PRF(第 1 代工作區金鑰衍生的命名金鑰, 明文 ID)：用明文的雜湊的話，Relay 可以拿已知的圖比對。
  mime 跟內容一起加密。v0.15 分享給訪客時，把那幾頁用到的 blob 金鑰個別包給他（每個 blob 的金鑰本來就不同）。
  原本的設計（每個 blob 一把隨機金鑰寫在 `blob:<id>#k=` 裡）要改所有解析 blob 網址的地方，也要在轉換時改寫正文，所以沒有採用。
- **保存**：桌面版的私鑰只放在 main process 的 Rust 端，用 safeStorage（系統鑰匙圈）加密存檔，不交給 renderer。
  Web 版做不到這麼嚴密（2026-12-01 使用者接受）：私鑰用 WebCrypto 不可匯出的金鑰加密後存在 IndexedDB，解開後只在 wasm 裡用。

### 6.2 同步（協定 v3，只有 E2EE 工作區用）

Relay 同時支援 v2 和 v3：明文工作區照舊走 v2（state vector、伺服器正本），舊客戶端不受影響；E2EE 工作區只接受 v3。

- **Relay 存什麼**：每份文件一串依序編號的密文紀錄 `(seq, 世代, 作者, 密文)`，加上最多一份快照 `(取代到第幾筆, 世代, 密文)`。
  Relay 不用 yrs，也不保存 Workspace 正本。
- **加密**：每筆 update 用 DK 加密，AAD = room + 文件 ID + 世代 + 種類，Relay 不能把密文搬到別的文件或冒充快照。
  每筆再用作者的 Ed25519 簽章，成員不能冒充別人送修改。
- **連線**：client 送 Manifest `[(文件 ID, 我已經有到第幾筆)]`；Relay 回後面的紀錄，落後到快照之前就先送快照。
- **送出修改**：客戶端每份文件記一個「Relay 已經有的 state vector」（收到和送出的紀錄都併進去）。
  即時修改直接加密送出；離線後重新連線時，送出 本地文件 對 這個 state vector 的差異。Relay 編號後轉播給其他連線。
- **合併**：某份文件在快照之後超過 200 筆或 1MB 時，有寫入權限的客戶端把完整狀態加密成新快照上傳，標記「取代到第 N 筆」；
  Relay 只接受比現有快照新的，然後刪掉 N 以前的紀錄。兩台同時合併時後到的被拒絕，不影響資料。
- **共編游標**：外框的文件 ID 留明文（Relay 用它過濾權限），內容用 DK 加密。
- **權限索引**：Relay 看不到檔案樹，改由客戶端上傳不含標題的父子關係 `(文件 ID, 上層 ID, 種類)`（2026-12-01 使用者同意）；
  `access.rs` 用它算資料夾底下有哪些文件、資料列屬於哪個資料庫。Relay 因此看得到結構的形狀，看不到名稱和內容。
- **清圖片**：Relay 不再自己判斷。有寫入權限的客戶端照原本的規則（30 天沒人引用）算出要刪的 blob，用 HTTP 通知 Relay 刪除。
- viewer 一樣拿得到 DK（要讀），Relay 照舊拒絕 viewer 送來的紀錄。

### 6.2.1 單篇分享和換金鑰

v0.15 的實作（2026-12-01）：

- **權限索引**：有寫入權限的成員的 App 從檔案樹和資料庫算出 `(文件 ID, 上層 ID, 種類)`（種類多了 `row` = 資料列，上層是資料庫），
  有變動時整份上傳（`PUT /api/rooms/{room}/e2ee/index`）。資料夾、筆記、資料庫另外附上加密的 `{title, order}`（用那個節點的 DK 加密），
  訪客的側欄解開它顯示標題；Relay 看得到結構的形狀，看不到名稱。
  Relay 用索引算訪客能存取哪些文件（`access.rs`，跟明文的工作區同一套規則），索引一變就重算、把新看得到的文件送出去。
- **索引只決定 Relay 送什麼密文，不決定誰拿得到金鑰**：有人竄改索引，訪客還是解不開沒包給他的文件。
- **訪客的金鑰**：成員（可以編輯以上）的 App 依**自己本地的檔案樹**算出每位訪客該拿到的東西，缺的就包給他的公鑰（`guest_keys`）：
  - `doc:<ID>`：那份文件每一代的 DK（JSON `{世代: 金鑰}`）。分享資料夾 / 資料庫時，底下的節點和資料列都算。
  - `blob:<明文 ID>`：那幾頁用到的圖片：Relay 上的 ID 和每一代的 blob 金鑰。訪客拿不到命名金鑰，看不到其他圖片。
  連線期間定期檢查（跟補包成員一樣），所以分享之後、在分享的資料夾裡新增頁面、換金鑰之後，訪客都會自動拿到。
  訪客拿到新的金鑰時重新連線，讓 Relay 把剛才解不開的內容再送一次。
- **訪客上傳圖片（v0.18）**：訪客沒有工作區的命名金鑰，改用**收件匣**：
  收件匣的金鑰對從工作區金鑰衍生（`e2ee::inbox_keys`，只有成員算得出私鑰），成員的 App 把公鑰發布在 Relay（`PUT .../e2ee/inbox-key`）。
  訪客用隨機金鑰加密圖片（綁定明文 ID），以密文的 SHA-256 當 Relay 上的 ID 上傳，再把（明文 ID, Relay ID, 金鑰）seal 給收件匣
  （`POST .../e2ee/inbox`）。成員的 App 定期檢查時解開、存進本地、用工作區金鑰重新上傳，刪掉收件匣和原本的密文；
  之後跟一般的圖片一樣，也會包給看得到那一頁的訪客。在那之前只有上傳的訪客自己看得到。
- **分享連結帶金鑰（v0.19）**：擁有者開連結時 App 產生一把連結金鑰，放在網址 `#k=` 後面（不會送到伺服器）。
  從它衍生的金鑰對（`e2ee::link_keys`）的公鑰登記在 Relay（`PUT .../e2ee/links/{doc}`），成員的 App 把那一頁（和底下新增的頁面）
  的金鑰包給它，存在 `link_keys`（訪客清單裡的 `link:<文件 ID>`）。拿到連結的人接受後，App 記下連結金鑰，
  連上時用邀請碼拿金鑰包（`GET /api/invites/{code}/e2ee`），打開後改包給自己的帳號公鑰——不用等成員上線。
  連結換新的時舊的金鑰包作廢；關掉連結時也換一代金鑰（拿到連結的人可能解開過）。
- 移除成員、**收回單篇分享**、撤銷 MCP 的 token：擁有者的客戶端產生新世代的 WK，重新包給剩下的人；之後的紀錄和快照都用新世代，
  Relay 拒絕舊世代的新紀錄。對方之前已經讀過的內容收不回來。
- MCP server：建立個人存取 token 時一起產生一組 MCP 專用的金鑰（`SHARE_DOC_KEY`），公鑰登記在 Relay（`user_keys.label = token:<id>`）；
  成員的 App 上線時自動把 WK 包一份給它（跟成員一樣）。撤銷 token 時作廢那把公鑰並標記要換金鑰。

### 6.2.2 從明文轉成 E2EE（單向）

1. 擁有者按「開啟端對端加密」→ 客戶端產生 WK、包給每位已經有帳號金鑰的成員。還沒有帳號金鑰的成員之後設定好時，由上線的成員補包。
2. 客戶端把每份文件的完整狀態加密成快照上傳，附上權限索引；圖片重新加密上傳、正文的引用改成新的 ID 和金鑰。
3. 全部上傳完，Relay 把 room 標成 E2EE、刪掉明文的正本和圖片，斷開所有 v2 連線（它們用 v3 重新連上）。中途失敗就維持明文，可以重來。
4. 轉了不能轉回來；要明文就匯出後另開一個工作區。

### 6.2.3 實作（v0.14）

- Rust：`crypto.rs`（演算法）、`e2ee.rs`（伺服器的 `SealedRoom`、客戶端的 `Session`）、`engine.rs`（給 napi / wasm 的 `SyncEngine`，
  同一個介面處理明文和 E2EE，也有金鑰管理的函式）。Relay：`keys.rs`（金鑰目錄）、`convert.rs`（金鑰和轉換的 HTTP API）、
  E2EE 的 room 存在 `<room>.e2ee.db`（`sd_storage::SqliteSealedStore`）。
- TS：`packages/sync-client/src/e2ee.ts`（`E2eeAccounts` 帳號金鑰、`E2eeSession` 連線時拿金鑰／補包／換金鑰、`convertToE2ee`）。
  客戶端的同步狀態（每份文件收到第幾筆、Relay 確定有的 state vector、有沒有沒送出的修改）存在桌面版工作區資料夾的
  `e2ee-state.json`、Web 版 IndexedDB 的 `meta`。帳號私鑰：桌面版 SecretStore（safeStorage）、Web 版 `host-wasm/src/keys.ts`。
- HTTP API：`GET/PUT /api/keys`、`PUT /api/keys/tokens/{id}`、`GET /api/rooms/{room}/e2ee`、`POST .../e2ee/wrap`、`POST .../e2ee/rotate`、
  轉換用的 `POST .../e2ee/begin`、`PUT .../e2ee/staging/docs/{doc}`、`PUT .../e2ee/staging/blobs/{id}`、`POST .../e2ee/commit`；
  E2EE 的 room 可以 `DELETE /blob/{room}/{id}`。
- SyncStatus 的錯誤：`e2ee-locked`（這台裝置沒有帳號金鑰）、`e2ee-no-key`（還沒有人把工作區金鑰包給你）。連線狀態有 `e2ee`（世代）。

### 6.2.4 其他

- GitHub Bridge 只在客戶端跑；推上 GitHub 的是**明文**，E2EE 工作區開啟匯出時要提醒使用者。
- 本機的 SQLite、IndexedDB、鏡像資料夾仍是明文；E2EE 保護的是 Relay 上的資料。
- 伺服器仍然看得到的 metadata：誰、什麼時間、資料大小、文件數量、檔案樹的形狀。
- 參考：secsync。

### 6.2.5 分版

- v0.14：帳號金鑰和恢復碼、新裝置（用恢復碼；v0.20 加上舊裝置核准）、WK / DK、協定 v3（密文紀錄、客戶端合併、加密游標、簽章）、圖片加密、
  從明文轉換、移除成員時換金鑰、MCP 專用金鑰。這一版的 E2EE 工作區還不能分享單頁給訪客。
- v0.15：E2EE 工作區的單篇分享、訪客、分享連結（等成員上線補包）、自動補包新文件的 DK。網址裡帶金鑰的分享連結之後再做。

### 6.3 E2EE 與非 E2EE 的能力差異

| 能力 | E2EE | 非 E2EE |
|---|---|---|
| 快照合併 | 客戶端 | 伺服器 |
| 全文搜尋 | 客戶端 | 伺服器 + 客戶端 |
| GitHub Bridge | 客戶端（Electron） | 伺服器 Worker |
| 忘記金鑰時救回 | 不可能 | 可以 |

### 6.4 已定案（2026-12-01）
- 每份文件一把金鑰（E2EE 工作區也能分享單頁給訪客）；Relay 可以看到不含標題的檔案樹（權限索引）；
  恢復用系統產生的 24 字恢復碼；Web 版也支援 E2EE 工作區，接受金鑰保護比桌面版弱。
- Relay 上的存法：沒開 E2EE 的工作區照舊存明文，行為和現在一樣；開了 E2EE 的工作區只存密文。
  不做「伺服器保管金鑰」的靜態加密（擋不住 Relay 管理者，防資料庫外流用磁碟加密即可，寫在自架說明）。
- 已經在用的明文工作區可以直接轉成 E2EE：客戶端加密後重新上傳整個工作區，Relay 刪掉明文。
- 單向：轉成 E2EE 之後不能再轉回明文（要改回去 = 匯出後另開一個工作區再匯入）。

## 7. Relay（可以自架）

Magic link 登入（v0.23，`crates/relay/src/magic.rs`）：App `POST /api/login/magic {email}` 拿到 `{id, poll}`（poll 只有 App 知道，
不交給 UI）；有帳號才寄信，沒有帳號也回一樣的東西、之後一直是「等待中」，不透露誰有帳號。信裡的連結 `<relay>/login/<code>`
GET 只顯示按鈕（信箱的連結掃描不會誤觸），POST 才核准；App 每 2 秒 `POST /api/login/magic/poll` 拿 session token（只拿得到一次）。
連結 15 分鐘失效、同一個 email 一小時最多 5 次。寄信用 `--mail-command`（整封信從 stdin 給）或 `--mail-dir`，沒設定就不提供（`/api` 的 `magicLink`）。

整個工作區的備份和搬家（v0.22，`crates/relay/src/backup.rs`）：備份是一個 SQLite 檔——room 的資料庫用 `VACUUM INTO` 複製
（明文或 E2EE 都一樣），加一張 `relay_backup` 表放工作區的資料（名稱、成員和單篇分享用 email、E2EE 的公鑰、私鑰備份、包好的金鑰、
收件匣、權限索引、簽章者）。還原時匯入的人是擁有者，其他人依 email 對到已經有的帳號；E2EE 的紀錄作者換成新的使用者 ID，
對不到的作者記在 `extra_signers`，舊的簽章還驗得過。HTTP：`GET /api/rooms/{room}/backup`（擁有者）、`POST /api/rooms/import[?room=]`；
命令列：`sd-relay backup` / `restore`。App 的「搬到另一台 Relay」= 下載 + 匯入 + 改同步設定（E2EE：新的 Relay 上沒有帳號金鑰時先帶過去同一把）。

> 目前的實作（`crates/relay`，`sd-relay`）：axum + tokio，每個 room 一個 SQLite 檔；有 Email + 密碼的帳號、工作區的 owner / editor / viewer、
> 邀請、註冊模式（見 5.2 的「帳號和權限」），預設只聽 127.0.0.1。以下是完整版的規劃。

- Rust：axum + tokio、yrs、sqlx（SQLite / Postgres）、object_store（本機磁碟 / S3）、tantivy、gix。
- 交付方式：單一執行檔 + Docker image；`config.yaml` + 環境變數；`docker compose up` 就能啟動。
- 帳號：伺服器內建帳號（email + 密碼 / magic link），可選擇接 OIDC。
- 客戶端可以同時登入多台伺服器；一個 workspace 屬於一台伺服器；v1 不做跨伺服器聯邦。
- 權限：workspace 或 doc 層級分 owner / editor / viewer，另有分享連結；在 WebSocket 握手時檢查。
- 營運：配額、限流、註冊模式（開放 / 只限邀請）、管理員介面。
- 搬家與備份：匯出和匯入整個 workspace（快照 + blob 打包）。

## 8. GitHub Bridge

- v1：單向匯出（等使用者停止編輯一段時間後批次 commit）+ 手動匯入（對上次匯出的版本算 diff，再套回 Doc）。
- v2：雙向同步。
- 在哪裡跑：
  - 伺服器 Worker：用 GitHub App，由每台伺服器的管理員自行註冊；只適用非 E2EE 的 workspace。
  - 客戶端（Electron）：用 gix。給 E2EE workspace 或沒有 Relay 的使用者。

匯出格式：
```
<note>.md                       frontmatter（props）+ body
<database>/_database.yaml       schema + views（可參考 Obsidian Bases 的格式）
<database>/<row-title>.md       每一列：frontmatter（屬性）+ 正文
assets/<blob-id>.<ext>
assets/<blob-id>.timeline.json  GIF 時間軸等衍生資料
```

### 8.0 決定變更：客戶端用 GitHub REST API，不用 gix（2026-11-30）
- gix 目前沒有 push；Web 版也不能用 gix。改用 REST 的 Git Data API（blobs / trees / commits / refs）：
  桌面版（main process）和 Web 版（api.github.com 支援 CORS）共用 `packages/github-bridge`，不需要 git 執行檔，也不用在本機留 clone。
- 推送：以遠端分支為 base 建新的 tree（快轉，不強制覆蓋）；只上傳 git blob sha 不同的檔案；內容沒變就不產生 commit。
  只刪除「我們產生的檔案」：上一次推送的 `.share-doc/manifest.json` 列出的路徑、`assets/`、`.share-doc/`；
  使用者在 GitHub 上自己加的檔案（README、`.github/`…）保留。空的 repo 先用 Contents API 建第一個 commit。
- 自動推送：停止編輯 1 分鐘後推（可關）。手動匯入：下載分支的檔案，一律匯入成新的工作區（跟 8.1 一樣）；
  「對上次匯出的版本算 diff 再套回 Doc」留到 v2 雙向同步。
- token：桌面版用 Electron safeStorage（系統鑰匙圈）加密存檔，只在 main process；系統沒有可用的加密時只放記憶體。
  Web 版存在 localStorage。token 不會出現在工作區清單裡。
- 測試：`packages/github-bridge/testing/fake-github.ts` 是假的 GitHub（真的 HTTP 伺服器，有 CORS），
  契約測試（napi、wasm）和 Electron E2E 都接它。

### 8.1 匯出和匯入（M5 已實作）
- Rust：`crates/core/src/transfer.rs`。匯出格式就是上面的格式，另外加上 `.share-doc/manifest.json`（ID 和順序），重新匯入時可以完整還原；有來回轉換測試保證「匯出 → 匯入 → 再匯出」完全相同。
- 沒有 manifest 的一般 Markdown 資料夾（例如 Obsidian vault）也能匯入：資料夾變成資料夾、`.md` 變成筆記、圖片變成 blob，連結會改成 `blob:`。
  Obsidian 的語法在匯入時轉成我們的（`crates/core/src/obsidian.rs`，v0.39）：`![[圖.png|300]]` → `![圖.png|300](路徑)`、
  `[[資料夾/筆記]]`、`[文字](筆記.md)` → `[[筆記]]`（我們的連結只看標題）、`==螢光筆==` → `<mark>`；圖片路徑跟 Obsidian 一樣依序找相對路徑、vault 根目錄、檔名。
  frontmatter 也認得 YAML 的清單（`tags:` 下面的 `- 項目`、`[a, b]`）和 `|` 多行文字。callout（`> [!note]`）、`%%註解%%`、`#標籤` 照原樣留著。
- Notion 的匯出（「Markdown & CSV」，檔名帶 32 位 hex ID）先轉成我們的格式再匯入（`crates/core/src/notion.rs`，v0.39）：
  檔名去掉 ID、用正文的 `# 標題`；CSV（有 `_all.csv` 就用它）變成資料庫，欄位型別從值推測（Yes/No、數字、日期、網址、關聯、檔案、單選、多選，其餘文字），
  列的順序跟 CSV 一樣（`_database.yaml` 的 `rowOrder`）；relation 的 `target` 寫資料庫的路徑，匯入時換成新的 ID。
  資料列底下的子頁面放到資料庫旁邊的「資料庫（子頁面）」資料夾。人員欄位分不出來，會變成多選。
  大型匯出外層 zip 裡還有 `Part-N.zip`：Host 先展開（`expandZips`）；桌面版在 macOS 可以直接選 zip。
- 匯入一律建立**新的** workspace，不會覆蓋現有資料。
- 垃圾桶裡的項目不匯出；formula、rollup 是計算結果，不寫進 frontmatter。
- manifest 版本 2（v0.7.0）：多了 `people`（保留人員 ID 和顏色）；person 欄位寫人員名稱（匯入時不在清單裡的名稱會新增），
  file 欄位寫 `{name, path, mime}`，path 指向 `assets/`（認不得的 MIME 用原本檔名的副檔名，匯入時也會讀進來）。版本 1 照樣能匯入。
- 桌面版：選資料夾匯出／匯入；Web 版：下載 zip／上傳 zip（fflate）。
- manifest 版本 4（v0.44.0）：留言放在 `.share-doc/comments/<頁面 ID>.json`（只有有留言的筆記、資料列才有），
  `{ version: 1, page, threads: [{ id, quote, from, to, created, resolved, messages }] }`。
  `Y.RelativePosition` 指向原本文件裡的項目，匯入後的文件是重新產生的，所以匯出時換成正文裡的位置（`from` / `to`，UTF-16，
  原文被整段刪掉時是 null），匯入時再用 yrs 的 `StickyIndex` 產生新的相對位置（編碼跟 Yjs 相同，契約測試從 JS 兩邊驗證）。
  只有 manifest 的匯入才讀留言（ID 跟原本一樣）；舊版匯入時略過。

## 9. 媒體：GIF 時間軸

- 上傳時在客戶端解碼（Rust 的 `gif` crate），按每一格的停留時間累加出時間軸。
  - 停留時間 ≤ 10ms 的格子當成 100ms，跟瀏覽器的播放行為一致。
  - 要正確處理 disposal method，把局部變化疊回前一格。
- 產生縮圖 sprite；每隔 N 格存一張完整畫面當作跳轉點，避免全部解碼吃光記憶體。
- 自動切段落（v0.6.0 實作）：建立跳轉點時本來就從頭畫過一遍，順便記下每一格 16×16 個亮度取樣點；
  跟前一格的平均差 ≥ max(20, 3 × 中位數) 算換場景，前一格停留 ≥ max(1 秒, 4 × 中位數) 算停頓；
  段落至少 max(0.5 秒, 總長 / 40)，最多 30 段（`crates/core/src/media.rs` 的 `segment_starts`，結果放在 `GifInfo.segments`）。
  每台裝置算出來一樣，不用存也不用同步。使用者自己改名、增刪段落（存進 Y.Map）留到之後。
- 時間點連結：`[[筆記#t=2.5]]`（秒）、`#frame=42`、`#seg=3`（都從 1 開始），指定 GIF 用 `[[筆記#demo.gif&t=2.5]]`
  （名稱是圖片的替代文字，`& # | [ ] = %` 用 %XX），沒指定是那篇的第一個；同一篇可以寫 `[[#t=2.5]]`。
  解析在 `packages/model/src/links.ts`（`parseGifFragment`）。點了之後打開那篇，找到播放器（`[data-doc-id] [data-gif-player]`），
  在編輯器看不到的地方時先捲過去，再 dispatch `sd-gif-seek` 事件，播放器暫停在那個位置。
  播放器的「複製這個時間點的連結」一律帶名稱（沒有替代文字時才省略）。
- 播放器：canvas、時間軸拖曳、滑過預覽縮圖、逐格前進後退、調整速度。
- 可以連到某個時間點：`blob:<id>#t=3.2`、`#frame=42`。
- 之後的優化：另外轉一份 MP4 / WebM。

實作備註（M4）：
- 解碼在 Rust（`crates/core/src/media.rs`，`gif` crate）；每一格只存調色盤索引，每 20 格存一張 RGBA 跳轉點。解碼後的資料超過 256MB、或畫布超過 4096×4096 會拒絕。
- 時間軸和縮圖目前在需要時才計算，並快取在記憶體（最近 4 個 GIF）；還沒有存成附屬 blob。做同步時再存，讓協作者不用重算。
- 播放器在 `packages/media`，透過 live preview 的 `mountMedia` 掛進 CodeMirror 的圖片 widget；blob 的 MIME 是 `image/gif` 時才用播放器，其他圖片照樣用 `<img>`。

## 10. 客戶端外殼

| 平台 | 外殼 | 接 Rust core 的方式 |
|---|---|---|
| 桌面 | Electron | napi-rs（main process 或 utilityProcess） |
| 手機 | Capacitor（備案：Tauri 2） | uniffi → Swift / Kotlin plugin |
| Web | 瀏覽器 | wasm |

選型理由：桌面版固定用 Chromium，避開 WebKit 碎片化（參考 OpenCode、Conductor 從 Tauri 換回 Electron 的案例）。iOS 一定是 WebKit，所以手機版 UI 做得精簡一點，CI 也要加 WebKit 的端對端測試。

### 10.1 手機：分三步

1. **手機版面 + PWA（已完成）**。版面只看視窗寬度（767px 以下），不看平台：`packages/app-shell/src/mobile.ts` 的 `useIsMobile()`，
   CSS 用 Tailwind 的 `max-md:`，觸控相關的用 `@media (hover: none)`／`(pointer: coarse)`（`packages/ui-kit/src/styles/mobile.css`）。
   所以手機瀏覽器、之後的 App、拉窄的桌面視窗是同一套，不會多出一份「手機版元件」要維護。
   - 側欄：同一個 `Sidebar`，手機版面時是抽屜（`useMobileNav`）；頁面頂端的 `MobileBar` 放最常用的幾個動作。
   - 螢幕鍵盤：`useVisualViewport` 把可視高度寫進 `--sd-vh`，整個 App 只佔鍵盤上方（iOS 鍵盤打開時版面不會自己縮）。
     `MobileEditBar` 在版面的最下面，所以剛好貼在鍵盤上方；它的動作在 `packages/editor/src/touch-actions.ts`，
     對「現在有焦點的編輯器」做，跟顯示方式無關（原始碼、混合、資料列正文都一樣）。
   - 右邊的面板（AI、留言）手機版面時加 `sd-mobile-sheet` 蓋滿畫面；沒有分割模式。
   - PWA：`apps/web/public/manifest.webmanifest`；`apps/web/sw.template.js` 在建置時由 `vite.config.ts` 的 `sd-pwa` plugin
     填入預先快取的清單輸出成 `/sw.js`。換頁先問網路、`/assets/` 先看快取；新版裝好後等分頁都關掉才接手。
2. **Capacitor 外殼**：先包現有的 Web 版（`host-wasm`、IndexedDB），目的是在實機上驗證編輯器。
3. **`host-capacitor`**：uniffi 接 Rust core，儲存用原生 SQLite。Capacitor 的橋接只傳 JSON，Yjs 更新和圖片要量過再決定怎麼傳（base64 或檔案路徑）。

### Electron 要求
- 安全：`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`；renderer 只能透過 preload 暴露的 Host API 做事。
- 啟動速度：`ready-to-show` 或骨架畫面、需要時才載入頁面、V8 code cache、main process 保持精簡。
- IPC：用 `MessagePort` 傳送 `Uint8Array`（直接轉移所有權）。

### 網址路由和多視窗（v0.25）
- 目前開的頁面寫在網址的 hash：`#/<工作區>/<頁面>/<資料列>`（`packages/host-api/src/route.ts`）。用 hash 是因為 Web 版是靜態檔案（不用設定伺服器），
  桌面版是 `file://`。ID 只在這台裝置有意義：工作區 ID 是本地的，加入同一個 Relay 工作區的每台裝置各自不同。
- `app-shell` 的 `Shell` 雙向同步：`useNav` 的 `current`、`row` 變了 → 寫網址（換頁、點開或關掉資料列用 `pushState`，
  從「沒開任何頁面」到開了一頁用 `replaceState`）；`popstate` / `hashchange` → 開那一頁（工作區不同就先換工作區）。
  開啟時網址指定的工作區優先於「上次開的」。資料列由 `DatabaseView` 的 `openRow` / `onOpenRowChange` 交給外面管理。
- Web 版：多個分頁本來就各自有 wasm、透過 BroadcastChannel 同步（v0.21），所以「在新分頁開啟」就是 `window.open` 帶著 hash。
- 桌面版：所有視窗共用 main process 裡的同一個 `DesktopBackend`（同一個工作區）。
  - 一個視窗的 `pushUpdate` 由 main 轉給其他視窗（遠端的修改本來就廣播給所有視窗）。
  - 一個視窗換了工作區，main 叫其他視窗跟著換（`sd:navigate`）；還沒跟上的視窗送來的 `pushUpdate`、`putBlob` 會被拒絕，
    不會把舊工作區的修改寫進新的工作區。
  - 外部連結 `share-doc://open/<工作區>/<頁面>/<資料列>`：打包好的 App 才向系統註冊（electron-builder 的 `protocols` + `setAsDefaultProtocolClient`）。
    macOS 從 `open-url` 進來，Windows、Linux 從第二個執行個體的參數（`second-instance`）進來，都交給最後拿到焦點的視窗。

### 指令面板和快捷鍵（v0.41）
- 快捷鍵只有一張表：`app-shell/src/shortcuts.ts` 的 `SHORTCUTS`（CodeMirror 寫法 `Mod-Shift-f`）。處理按鍵（`matchShortcut`）、按鈕提示、
  指令面板右邊的提示、快捷鍵總覽（`?`）都讀它；格式的快捷鍵直接用 editor 的 `FORMAT_KEYS`（編輯器的 keymap 也是）。
- 指令面板（Ctrl+K）的清單是固定的（`commands.ts` 的 `COMMANDS`，名稱在語系檔 `commands.items`，測試檢查每種語言都有），
  但「做什麼」由本來就有那個功能的元件在掛著時註冊（`useCommand(id, run)`，同一個指令後掛上的優先）。所以面板只列出現在做得到的事，
  也不用另外寫一份動作；新增一個按鈕、選單項目時，順便 `useCommand` 一行就會出現在面板裡。
- 編輯動作（插入 `/` 選單的語法、格式、留言）對「最後有焦點的編輯器」做：`editing` 裡的 `trackEditorFocus` 記住它，
  所有模式和資料列正文都有。面板關好（`onCloseAutoFocus`）之後才把焦點交回編輯器再執行。
- 搜尋自己排（`rankCommands`）：每個字都要出現在名稱或英文關鍵字裡，不做模糊比對。cmdk 1.1 的分組排序找不到分組（用內部 id 查 `data-value`），模糊比對也太寬鬆。
- 「開始使用」：新的工作區（第一次打開 App 的預設工作區、從選單建立的）放一篇（`welcome.ts`）。加入、匯入的工作區不放，避免同步給所有人。

### Host API（草案）
```ts
interface Host {
  openDoc(id: string): Promise<Uint8Array>;            // 初始快照
  pushUpdate(id: string, update: Uint8Array): void;
  onUpdate(id: string, cb: (u: Uint8Array) => void): () => void;
  putBlob(data: Uint8Array, mime: string): Promise<BlobRef>;
  getBlob(ref: BlobRef): Promise<Uint8Array>;
  search(query: string): Promise<Hit[]>;
  // auth、workspace、成員、金鑰相關介面待定
}
```

## 11. Repo 結構（預定）

```
crates/
├─ core         doc、crypto、sync、serialize、media（純 Rust，不碰 IO）
├─ storage      儲存介面 + SQLite 實作
├─ server       Relay（axum）
├─ bridge-git   GitHub Bridge（伺服器和客戶端共用）
└─ bindings/
   ├─ wasm
   ├─ napi       → Electron
   └─ uniffi     → Capacitor plugin
packages/
├─ ui             TS UI
├─ host-electron
├─ host-capacitor
└─ host-wasm
apps/
├─ desktop        Electron
├─ mobile         Capacitor
└─ web
```

## 12. 授權（決定）
- 整個專案採 **AGPL-3.0**。
- 目前的依賴（pele、Yjs、yrs、rusqlite、napi-rs、shadcn、Tailwind、TanStack）都是 MIT 授權，可以併入 AGPL 的專案。新增依賴時要確認授權相容（避免 GPL 不相容或專有授權）。
