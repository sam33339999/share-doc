# share-doc

## `/` 選單要跟著支援的語法更新

`/` 選單（`packages/editor/src/slash-commands.ts` 的 `SLASH_COMMANDS`）就是「目前支援哪些輸入」的清單。
只要新增了編輯器支援的語法或區塊類型（新的 Markdown 語法、`:::` 版面容器、圖表種類、內嵌媒體…），
就要同時把它加進 `SLASH_COMMANDS`，不能只做渲染：

- 在 `SLASH_COMMANDS` 加一項：`id`、分組（`basic` / `layout` / `inline`）、英文 `keywords`、右邊顯示的 `syntax`、`snippet()` 範本
- 在 `packages/i18n/src/locales/zh-TW.json` 和 `en.json` 的 `slash.commands` 補上名稱
- 在 `packages/editor/test/slash-commands.test.ts` 的 `INSERTS` 表補上選了之後插入的內容和游標位置（`‸`）
- 在 `packages/editor/test/render-parity.test.ts` 的 `RENDERS` 表補上混合模式和預覽模式各渲染成什麼

後三項有測試會擋：`INSERTS`、`RENDERS` 的型別是 `Record<SlashCommandId, …>`，漏寫 typecheck 就失敗；
`packages/app-shell/test/slash-labels.test.ts` 檢查每個指令、分組在每種語言都有名稱。
第一項（新語法有沒有進 `/` 選單）只有 `:::` 容器有自動檢查（`CONTAINER_KINDS` 每一種都要在 `CONTAINER_COMMANDS` 對應到一個指令，漏了 typecheck 失敗）；
其他語法要自己記得。

## 編輯模式（原始碼、混合、分割、預覽）要一致

新功能不能只做在其中一個模式。

- **編輯功能**（`/` 選單、`[[` 自動完成、貼上檔案、版面工具列…）加在 `packages/app-shell/src/editor-setup.tsx` 的 `editing`，
  不要加在 `livePreview` 或某個模式的元件裡。所有能編輯正文的地方（三種編輯模式、資料列正文）都經過 `EditableMarkdown`，所以會一起拿到。
- **顯示**：新語法在混合模式（`livePreview`）和預覽（`renderMarkdown`，分割模式右邊也是它）都要渲染，寫進 `RENDERS`。
  還沒做到的一邊標成 `{ gap: '原因' }`，不要省略。
- E2E `apps/desktop/e2e/m19-mode-parity.spec.ts` 從畫面上的模式切換讀出所有模式，每個編輯器、每個預覽跑同一組操作；
  新的編輯功能也加一步到它的 `checkEditing`。

## 手機版面（窄螢幕、觸控）

視窗比 768px 窄就是手機版面（`packages/app-shell/src/mobile.ts` 的 `useIsMobile()`；CSS 用 Tailwind 的 `max-md:`）。
只看寬度、不看平台，所以沒有另一份「手機版元件」：同一個元件在窄螢幕換排法。

- 新的頁面、面板、對話框要在窄螢幕排得下：左右留白用 `max-md:px-4`，一排按鈕放不下就換行（`max-md:flex-wrap`），
  右邊的面板加 `sd-mobile-sheet` 蓋滿畫面。整頁不能左右捲（`mobile.spec.ts` 的 `noOverflow`）。
- 不要有「滑鼠移上去才出現」的唯一入口：觸控螢幕沒有 hover。用 `group-hover` 藏起來的按鈕加 `sd-touch-show`／`sd-touch-flex`／`sd-touch-block`
  （`packages/ui-kit/src/styles/mobile.css`）。
- 螢幕鍵盤上打不到的編輯動作（Tab、Ctrl+Z…）加到 `packages/editor/src/touch-actions.ts` 的 `TOUCH_ACTIONS`、
  `MobileEditBar` 的圖示和語系檔的 `mobile.actions`（`packages/app-shell/test/mobile.test.ts` 檢查每種語言都有名稱）。
- E2E `apps/web/e2e/mobile.spec.ts` 在手機尺寸的 Chromium（`mobile-chrome`）和 WebKit（`mobile-safari`）跑；
  它的 `checkEditing` 跟 m19 一樣每個編輯模式都跑一次，新的觸控編輯動作加一步進去。

## 版本號和更新紀錄（SemVer）

整個 repo 共用一個版本號（以根目錄 `package.json` 為準），規則寫在 `CHANGELOG.md` 開頭。

- 使用者看得到的改動（新功能、行為改變、修正），要在**同一個 commit** 裡加一行到 `CHANGELOG.md` 的「未發布」底下，
  分類用 新增 / 變更 / 修正 / 移除 / 安全性 / 開發。寫「使用者會注意到什麼」，不是實作細節。
- 不要手動改各處的版本號；發布用 `pnpm release <patch|minor|major>`（更新所有 `package.json`、`Cargo.toml`、`Cargo.lock`），
  然後 commit「發布 vX.Y.Z」並打 tag `vX.Y.Z`。CI 會檢查各處版本號一致（`node scripts/version.mjs check`）。
- 專案的 Stop hook（`.claude/settings.json` → `scripts/hooks/changelog-check.mjs`）會在結束回合時檢查：改了 `apps/*/src`、`packages/*/src`、`crates/*/src` 卻沒在「未發布」新增項目就擋下來；真的不需要寫時說明理由再結束一次即可。
- 同步協定（`crates/core/src/sync.rs` 的 `PROTOCOL_VERSION`）、匯出格式這種跨版本互通的格式有自己的版本號，改了要在更新紀錄寫清楚。

## MCP server（`apps/mcp`）要跟著資料結構更新

MCP server 用 `packages/model` 讀寫和 App 一樣的 Yjs 文件。改了資料結構（新的欄位類型、文件結構、新的頁面種類）時，
也要更新 `apps/mcp/src/tools.ts`（值的轉換 `toStored`、顯示 `display`）和它的測試。
新增欄位類型時 `toStored` 的 `never` 檢查會讓 typecheck 失敗，提醒你處理。
