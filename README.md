# share-doc

離線優先、可以多人即時共編的文件工具（Markdown + Notion 式 Database + 圖片 / GIF）。
目前是 **MVP：只在本地使用（單機、個人用）**。

## MVP 功能

- **筆記**：Markdown 原始碼 + live preview、Mermaid 圖表（pele）、貼上或拖曳圖片、`[[連結]]` 與自動完成、`/` 選單插入標題、清單、表格、版面容器等語法、程式碼區塊上色（Shiki，預覽和編輯器都有）
- **檔案樹**：資料夾、拖曳移動、改名、垃圾桶與還原、多個工作區、快速切換（Ctrl+P）
- **資料庫**（Notion 式）：文字、數字、單選、多選、日期、核取方塊、網址、關聯、彙總、公式；
  表格、看板、日曆檢視，篩選（AND / OR）、排序、分組；每一列可以點開寫正文
- **GIF 時間軸**：拖曳時間軸跳轉、滑過預覽縮圖、逐格前進後退、調整速度
- **尋找與問答**：專門的頁面，輸入問題後 AI 在工作區裡搜尋、讀過相關頁面再回答，並附上來源連結（要設定 AI 的生成模型；沒設定時就是搜尋）
- **尋找**（Ctrl+Shift+F）：中英文都能搜，涵蓋筆記、HTML 頁面、資料庫與資料列（含欄位值）；可以打關鍵字或一整句話，依相關程度排序
- **GitHub**：把工作區推成 GitHub repo 的 commit（手動或停止編輯後自動推送）、從 GitHub 匯入成新的工作區
- **鏡像資料夾**（桌面版）：持續把工作區寫成唯讀的 Markdown 資料夾，給其他編輯器、git、grep 用
- **匯出與匯入**：Markdown + frontmatter + assets 的資料夾（Web 版是 zip），可以完整還原，也能匯入一般的 Markdown 資料夾、Obsidian vault 和 Notion 的匯出（Markdown & CSV，資料庫會轉成資料庫）
- **指令面板**（Ctrl+K）：所有動作都搜得到（切換模式、新增頁面、插入語法、留言、設定…）；不在打字時按 `?` 看所有快捷鍵；新的工作區有一篇「開始使用」
- 介面：繁體中文（i18n 架構已就緒）、深色與淺色主題
- **反向連結**：筆記底部列出連到這篇的筆記和資料列
- **手機**：Web 版在窄螢幕自動換成手機版面（側欄抽屜、鍵盤上方的編輯按鈕），可以安裝到主畫面（PWA），沒有網路也打得開。
  要在手機上用：把 `apps/web/dist`（`pnpm --filter @share-doc/web build`）放到任何 HTTPS 的靜態網站空間，用手機瀏覽器打開後選「安裝／加入主畫面」
  （安裝和離線需要 HTTPS；只想在區網試版面可以 `pnpm --filter @share-doc/web dev --host`）
- **同步（最小版本）**：透過自己架的 Relay 即時同步多台裝置（桌面版、Web 版都可以）；離線時照常編輯，重新連線後自動合併

- 機制設計：[docs/architecture.md](docs/architecture.md)
- MVP 範圍：[docs/mvp.md](docs/mvp.md)
- 接下來可以做的：[docs/roadmap.md](docs/roadmap.md)
- 疑難排解：[docs/troubleshooting.md](docs/troubleshooting.md)
- 授權：[AGPL-3.0](LICENSE)

## 開發環境

- Node：用 [fnm](https://github.com/Schniz/fnm) 管理，版本寫在 `.node-version`（26）。`fnm use` 之後再執行 pnpm。
- pnpm：版本鎖在 `package.json` 的 `packageManager`。
- Rust：版本鎖在 `rust-toolchain.toml`；測試用 `cargo-nextest`（`cargo install cargo-nextest --locked`）。
  新機器或升級 Rust 版本後，先跑 `rustup toolchain install` 再 build，原因見 [docs/troubleshooting.md](docs/troubleshooting.md)。
- wasm-bindgen CLI：版本要和 `Cargo.lock` 的 `wasm-bindgen` 一致（`cargo install wasm-bindgen-cli --version 0.2.130 --locked`）。

```sh
fnm use
rustup toolchain install   # 依 rust-toolchain.toml 安裝 Rust（避免 build 時平行下載衝突）
pnpm install
pnpm build          # napi addon、各套件、Electron
pnpm dev:desktop    # 開發模式啟動桌面版
pnpm dev:web        # 開發模式啟動 Web 版
pnpm package:linux   # Linux：build 並打包成 apps/desktop/release/share-doc-<版本>.AppImage 和 linux-unpacked/（package:desktop 是同一件事）
pnpm start:linux     # 開啟上面打包好的 linux-unpacked/share-doc（不會重新建置）
pnpm package:mac    # macOS：build 並打包成 apps/desktop/release/mac-arm64/share-doc.app（Intel 是 mac/）
pnpm start:mac      # 開啟上面打包好的 .app
pnpm gen:types      # 從 Rust 產生 host-api 的 TS 型別
pnpm relay          # 在 127.0.0.1:8787 啟動同步用的 Relay（資料存在 ./relay-data）
pnpm check          # 全部測試：Rust、型別檢查、單元／元件／契約測試、E2E、打包後冒煙測試
```

## 同步（Relay）

```sh
pnpm relay                                    # 或：cargo run -p sd-relay --release -- --listen 0.0.0.0:8787 --data /path/to/data
```

同步一定要登入 Relay 上的帳號（Email + 密碼）：

1. 在第一台裝置點側欄右下角的雲朵圖示，填 Relay 位址（預設 `ws://127.0.0.1:8787/sync`），註冊後「開始同步」。
   Relay 上第一個註冊的人是**管理員**；之後預設**只限邀請**才能註冊（`--registration open` 改成開放註冊）。
2. 邀請別人：同步設定 →「成員」→ 選權限（擁有者 / 可編輯 / 只能檢視）→「產生邀請連結」。
   對方在「加入 Relay 上的工作區」貼上連結，沒有帳號可以直接用它註冊。
3. 自己的另一台裝置：「加入 Relay 上的工作區」填 Relay 位址，登入後從清單選工作區。

只能檢視的人看得到內容，但不能修改。擁有者可以隨時改權限或移除成員，連線中的人立刻生效。

單篇分享：擁有者在頁面上方的「分享」（資料夾在檔案樹的右鍵選單）可以把某一頁分享給別人，或開分享連結（拿到連結的人可以用它註冊）。
不是成員的人是**訪客**：只看得到分享給他的頁面（資料夾、資料庫會連同底下的內容），可以編輯權限是「可編輯」的頁面和資料庫的列，
但不能新增、改名或搬移頁面。單篇分享也能把只能檢視的成員提高成可以編輯那一頁。
忘記密碼：在伺服器上執行 `sd-relay reset-password <email> --data <資料夾>` 換成臨時密碼。

用 email 連結登入（magic link）：Relay 加上 `--mail-command "sendmail -t"`（或其他從 stdin 收信的寄信程式；開發時可以用 `--mail-dir <資料夾>`
把信存成檔案），登入表單會多一個「寄登入連結到信箱」。信裡的連結在瀏覽器打開、按下按鈕，App 就登入了（15 分鐘內有效）。
Relay 在反向代理後面時用 `--public-url https://…` 指定連結的網址。

備份和搬家：擁有者在同步設定的「備份和搬家」可以下載 Relay 上整個工作區的備份（`.sdbackup`：內容、圖片、成員、加密的金鑰資訊），
或直接「搬到另一台 Relay」（要先在那台登入；成員依 email 對應，其他成員要在自己的 App 改同步設定）。
伺服器管理員也可以用 `sd-relay backup <room> --out <檔案>`、`sd-relay restore <檔案> --owner <email> [--room <新的 ID>]`。

端對端加密（每個工作區自己選）：同步設定裡的「端對端加密」。第一次要設定帳號金鑰，App 會給你一組 24 個字的**恢復碼**，
請抄下來：換裝置時要用它還原金鑰（手邊還有已經設定好的裝置的話，也可以選「用另一台裝置核准」，比對兩邊的 6 位數號碼後按核准）。
恢復碼和所有裝置都不見的話，加密的工作區就再也打不開。擁有者按「開啟端對端加密」後，
App 把整個工作區加密後重新上傳，Relay 刪掉原本的明文，之後只存加密過的內容（筆記、資料庫、圖片、游標都加密）。
其他成員在自己的 App 設定好金鑰，其他成員的 App 上線時會自動把工作區的金鑰給他。開啟後**不能關掉**；移除成員時會自動換一代金鑰。
加密的工作區也能分享單頁：訪客設定好帳號金鑰後，你（或其他可以編輯的成員）的 App 上線時會自動把那幾頁和裡面圖片的金鑰給他；
分享連結的網址裡帶著一把金鑰（`#k=` 後面，不會送到伺服器），拿到連結的人不用等任何人上線就看得到；
訪客貼的圖片要等成員的 App 上線後，其他人才看得到。收回分享時也會換一代金鑰。匯出到 GitHub 的內容不加密。

> ⚠️ 沒有開啟端對端加密的工作區，Relay 看得到內容。請用自己架設或信任的 Relay（對外開放時放在 HTTPS 反向代理後面，用 `wss://`），
> 也建議把 Relay 的資料夾放在加密的磁碟上。

區域網路：在當伺服器的那台跑 `pnpm relay --listen 0.0.0.0:8787 --data ~/share-doc-relay`，其他裝置填 `ws://<那台的 IP>:8787/sync`。
同步的範圍是整個工作區：檔案樹、筆記、資料庫，以及圖片和 GIF。

## MCP：讓 Claude 加入工作區

`apps/mcp` 是一個 MCP server，透過 Relay 加入你的工作區，跟另一台裝置一樣同步。
Claude 寫的內容會一段一段出現在 App 裡，App 也會顯示 Claude 的頭像和游標。

1. 在 App 開始同步，記下 Room ID（雲朵圖示 → 同步設定）。
2. 設定頁 →「帳號」→ 建立一個個人存取 token（例如叫「Claude MCP」），複製起來。權限跟你的帳號一樣：只能檢視的工作區，Claude 也只能讀。
3. 建置：`pnpm build`（產生 `apps/mcp/dist/main.js`，只需要 Node 和 repo 裡的原生模組）。
4. 加到 Claude Code（token 只能用環境變數給，不要放在命令列參數）：

```sh
claude mcp add share-doc --env SHARE_DOC_TOKEN=<token> -- node /path/to/share-doc/apps/mcp/dist/main.js \
  --relay ws://127.0.0.1:8787/sync --room <Room ID>
```

端對端加密的工作區：設定好帳號金鑰之後建立 token，App 會一起顯示一把給 MCP 的金鑰，再加上 `--env SHARE_DOC_KEY=<金鑰>`。
工作區的金鑰會在你的 App 上線時自動給它；撤銷 token 時這把金鑰也作廢（工作區會換一代金鑰）。

其他選項：`--name`（App 裡顯示的名字，預設 Claude）、`--color`、`--typing-ms`（打字速度，0 = 一次寫完）、
`--data`（本地副本的位置，預設 `~/.local/share/share-doc-mcp`）。也可以用環境變數 `SHARE_DOC_RELAY`、`SHARE_DOC_ROOM`…

工具：`list_pages`、`read_page`、`search`、`backlinks`、`create_page`、`edit_page`、`create_database`、`add_property`、`read_database`、`add_row`、`update_row`。

> ⚠️ Claude 寫入的內容不能用你的 Ctrl+Z 復原（共編時每個人只復原自己的修改）。不需要時到設定頁撤銷 token。

## 專案結構

```
crates/      Rust：core（文件模型、同步協定）、storage（SQLite）、relay（sd-relay）、bindings-*（napi / wasm）
packages/    TS：host-api、host-*、ui-kit（shadcn）、editor、i18n、app-shell…
apps/        desktop（Electron）、web、mcp（MCP server）
docs/        設計文件
```

套件之間的規則：UI 套件只能透過 `@share-doc/host-api` 跟平台溝通，不能直接 import Electron 或 wasm。

## 測試分層

| 層 | 工具 | 位置 |
|---|---|---|
| Rust core（含 CRDT 收斂 proptest） | cargo-nextest | `crates/*` |
| Host API 契約測試（同一套測試跑在每個 Host 上） | Vitest | `packages/host-api/src/contract.ts` |
| UI 元件 | Vitest | `packages/*/test` |
| Electron E2E | Playwright `_electron` | `apps/desktop/e2e` |
| Web E2E（Chromium、Firefox、WebKit；手機版面：Pixel 7、iPhone 14） | Playwright | `apps/web/e2e` |
| 打包後冒煙測試（Fuses、原生模組、存檔） | Playwright（CDP） | `apps/desktop/e2e-packaged` |
| 輸入法等無法自動化的項目 | 手動 | `docs/manual-test-checklist.md` |

沒有顯示器的 Linux（CI、SSH）上，E2E 會自動改用 `--ozone-platform=headless`。
WebKit 在 Ubuntu 上需要系統函式庫（例如 `libavif16`），可以用 `pnpm --filter @share-doc/web exec playwright install-deps webkit` 安裝。
