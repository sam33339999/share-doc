# share-doc

## `/` 選單要跟著支援的語法更新

`/` 選單（`packages/editor/src/slash-commands.ts` 的 `SLASH_COMMANDS`）就是「目前支援哪些輸入」的清單。
只要新增了編輯器支援的語法或區塊類型（新的 Markdown 語法、`:::` 版面容器、圖表種類、內嵌媒體…），
就要同時把它加進 `SLASH_COMMANDS`，不能只做渲染：

- 在 `SLASH_COMMANDS` 加一項：`id`、分組（`basic` / `layout` / `inline`）、英文 `keywords`、右邊顯示的 `syntax`、`snippet()` 範本
- 在 `packages/i18n/src/locales/zh-TW.json` 和 `en.json` 的 `slash.commands` 補上名稱
- 在 `packages/editor/test/slash-commands.test.ts` 補測試：選了之後插入的內容和游標位置
