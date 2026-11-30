# 手動測試清單

## 輸入法組字：已自動化的部分

用 Chromium 的 CDP（`Input.imeSetComposition`）模擬組字，事件順序和真的注音、倉頡、拼音一樣
（組字中的 Enter 是 keyCode 229、`isComposing=true`）。以下項目每次 CI 都會跑：

| 項目 | 測試 |
|---|---|
| 正文組字中按 Enter 只確認選字，不會換行 | 桌面 `m9-ime.spec.ts`、Web `ime.spec.ts`（只跑 Chromium） |
| 標題欄組字中按 Enter，不會跳到正文 | 同上 |
| 檔案樹改名時組字，Enter 只確認選字 | `m9-ime.spec.ts` |
| `[[` 自動完成：組字確認後候選清單正確篩選 | `m9-ime.spec.ts` |
| `/` 選單：組字中按 Enter 不會套用選單項目 | `m9-ime.spec.ts` |
| live preview 的標題、粗體、連結那幾行組字，結果正確 | `m9-ime.spec.ts` |
| Database：Row Page 標題、表格儲存格、select 建立選項 | `m9-ime.spec.ts` |
| 復原以整段組字為單位，不會一次只退一個注音符號 | `m9-ime.spec.ts` |

> 寫 E2E 注意：Playwright 的 `Control+Shift+z` 送出的 `key` 是小寫 `z`（真的鍵盤是 `Z`），
> CodeMirror 會當成 Ctrl+Z。測重做要用 `ControlOrMeta+Shift+KeyZ`。

## 仍需手動（每個版本發布前，桌面版 + Web 版）

模擬組字測不到真的輸入法視窗，也測不到 Firefox / Safari 的組字事件。

- [ ] 用系統的注音輸入法在正文打一段字：選字框貼著游標，畫面不跳動
- [ ] 在 live preview 的標題、粗體行組字時，標記顯示 / 隱藏不會讓選字框跳走
- [ ] Firefox、Safari（Web 版）：正文、標題、`/` 選單組字中按 Enter 只確認選字
- [ ] macOS 的注音：組字中按 Shift 切換中英，不會留下半個組字

## 其他

- [ ] 深色和淺色主題切換時，編輯器、Mermaid 圖表、UI 元件一起改變
- [ ] 拖曳圖片檔到編輯器，圖片插入在放開的位置
