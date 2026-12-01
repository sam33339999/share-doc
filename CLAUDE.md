# share-doc

## `/` 選單要跟著支援的語法更新

`/` 選單（`packages/editor/src/slash-commands.ts` 的 `SLASH_COMMANDS`）就是「目前支援哪些輸入」的清單。
只要新增了編輯器支援的語法或區塊類型（新的 Markdown 語法、`:::` 版面容器、圖表種類、內嵌媒體…），
就要同時把它加進 `SLASH_COMMANDS`，不能只做渲染：

- 在 `SLASH_COMMANDS` 加一項：`id`、分組（`basic` / `layout` / `inline`）、英文 `keywords`、右邊顯示的 `syntax`、`snippet()` 範本
- 在 `packages/i18n/src/locales/zh-TW.json` 和 `en.json` 的 `slash.commands` 補上名稱
- 在 `packages/editor/test/slash-commands.test.ts` 的 `INSERTS` 表補上選了之後插入的內容和游標位置（`‸`）

後兩項有測試會擋：`INSERTS` 的型別是 `Record<SlashCommandId, …>`，漏寫 typecheck 就失敗；
`packages/app-shell/test/slash-labels.test.ts` 檢查每個指令、分組在每種語言都有名稱。
第一項（新語法有沒有進 `/` 選單）沒有自動檢查，要自己記得。

## 版本號和更新紀錄（SemVer）

整個 repo 共用一個版本號（以根目錄 `package.json` 為準），規則寫在 `CHANGELOG.md` 開頭。

- 使用者看得到的改動（新功能、行為改變、修正），要在**同一個 commit** 裡加一行到 `CHANGELOG.md` 的「未發布」底下，
  分類用 新增 / 變更 / 修正 / 移除 / 安全性 / 開發。寫「使用者會注意到什麼」，不是實作細節。
- 不要手動改各處的版本號；發布用 `pnpm release <patch|minor|major>`（更新所有 `package.json`、`Cargo.toml`、`Cargo.lock`），
  然後 commit「發布 vX.Y.Z」並打 tag `vX.Y.Z`。CI 會檢查各處版本號一致（`node scripts/version.mjs check`）。
- 專案的 Stop hook（`.claude/settings.json` → `scripts/hooks/changelog-check.mjs`）會在結束回合時檢查：改了 `apps/*/src`、`packages/*/src`、`crates/*/src` 卻沒在「未發布」新增項目就擋下來；真的不需要寫時說明理由再結束一次即可。
- 同步協定（`crates/core/src/sync.rs` 的 `PROTOCOL_VERSION`）、匯出格式這種跨版本互通的格式有自己的版本號，改了要在更新紀錄寫清楚。

