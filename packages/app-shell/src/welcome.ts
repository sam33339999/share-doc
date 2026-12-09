// 「開始使用」：新的工作區（第一次打開 App 時的預設工作區、從選單建立的工作區）自動放一篇。
// 加入別人的工作區、匯入時不放：那些工作區本來就有內容，放了會同步給所有人。
// 刪掉之後，指令面板的「開始使用」會再建一篇。
import type { DocRegistry } from '@share-doc/host-api'
import { i18next, LANGUAGES, type Language } from '@share-doc/i18n'
import { createNode, findByTitle, isInTrash, type TreeNode } from '@share-doc/model'
import type * as Y from 'yjs'

const ZH = `這篇介紹 share-doc 的基本用法。看完可以刪掉；之後想再看，按 Ctrl+K 打開指令面板，選「開始使用」就會再出現。

> 快捷鍵寫的是 Ctrl，macOS 上按 ⌘。

## 找到所有功能

- **Ctrl+K 指令面板**：所有動作都搜得到。例如打「分割」切換成分割模式、打「資料庫」新增資料庫、打「表格」在游標的位置插入表格。
- **? 快捷鍵總覽**：不在打字的時候按 \`?\`，列出所有快捷鍵。
- **Ctrl+P 快速切換**：打標題打開頁面；**Ctrl+Shift+F** 在所有頁面和資料列的內容裡找，可以打關鍵字，也可以打一整句話。
- **尋找與問答**（側欄的問號圖示，或連按兩次 Ctrl+Shift+F）：設定 AI 之後，直接問問題，AI 會在工作區裡找、讀過再回答，並附上來源。

## 寫筆記

- 在行首打 \`/\` 列出所有能插入的東西：標題、清單、待辦、表格、程式碼、Mermaid 圖表、並排、嵌入頁面…右邊是對應的語法，熟了可以直接打。
- 打 \`[[\` 連到別的頁面；\`![[頁面]]\` 把那一頁嵌進來。
- 選取文字會出現工具列：粗體、顏色、留言。
- 貼上或拖進圖片、GIF 就會上傳。

- [ ] 勾一下這個待辦
- [ ] 打 \`/\` 插入一個表格

## 複習

把要記的東西寫成卡片，側欄底部的**複習**（畢業帽圖示）會在快忘記的時候拿出來考你。

- 問答卡片：一行寫 \`問題 :: 答案\`（\`::\` 兩邊要有空白）。
- 挖空卡片：用 \`{{ }}\` 把要記的詞包起來，例如 \`台灣最高的山是{{玉山}}\`。
- 打 \`/\` 選「問答卡片」「挖空卡片」也可以；設定 AI 之後，選取一段文字，工具列的最後一個按鈕可以請 AI 幫你出題。

## 顯示模式

右上角可以切換**原始碼**、**混合**、**分割**、**預覽**；Ctrl+E 在編輯和預覽之間切換。

## 資料庫和 HTML 頁面

側欄上面的按鈕可以新增筆記、資料夾、資料庫（表格、看板、日曆…）和 HTML 頁面。

## 一起編輯

左下角的同步狀態可以連到 Relay，邀請別人一起即時編輯，也可以開啟端對端加密。不同步也能用，所有資料都存在這台裝置上。
`

const EN = `This page walks you through share-doc. Delete it when you are done; to see it again, press Ctrl+K to open the command palette and choose "Getting started".

> Shortcuts are written with Ctrl; on macOS press ⌘.

## Find everything

- **Ctrl+K command palette**: every action is searchable. Type "split" to switch to split mode, "database" to create a database, "table" to insert a table at the cursor.
- **? keyboard shortcuts**: press \`?\` when you are not typing to list every shortcut.
- **Ctrl+P quick switcher**: type a title to open a page; **Ctrl+Shift+F** finds pages and rows by content: type keywords or a whole sentence.
- **Find & ask** (the question-mark icon in the sidebar, or Ctrl+Shift+F twice): once AI is set up, ask a question and AI searches the workspace, reads what it finds and answers with its sources.

## Writing

- Type \`/\` at the start of a line to list everything you can insert: headings, lists, to-dos, tables, code, Mermaid diagrams, columns, embedded pages… The syntax is shown on the right, so you can type it directly later.
- Type \`[[\` to link to another page; \`![[Page]]\` embeds that page.
- Select text to get a toolbar: bold, color, comment.
- Paste or drop images and GIFs to upload them.

- [ ] Tick this to-do
- [ ] Type \`/\` and insert a table

## Review

Write what you want to remember as cards; **Review** at the bottom of the sidebar (the graduation cap) quizzes you just before you would forget.

- Q&A card: a line like \`question :: answer\` (with spaces around \`::\`).
- Cloze card: wrap the word to remember in \`{{ }}\`, e.g. \`The highest mountain in Taiwan is {{Yushan}}\`.
- You can also type \`/\` and pick "Flashcard" or "Cloze"; once AI is set up, select some text and use the last toolbar button to have AI write the cards.

## Display modes

Switch between **Source**, **Hybrid**, **Split** and **Preview** at the top right; Ctrl+E toggles between editing and preview.

## Databases and HTML pages

The buttons at the top of the sidebar create notes, folders, databases (table, board, calendar…) and HTML pages.

## Working together

The sync status at the bottom left connects to a Relay so others can edit with you in real time, optionally end-to-end encrypted. Without sync everything still works and stays on this device.
`

export const WELCOME: Record<Language, { title: string; body: string }> = {
  'zh-TW': { title: '開始使用', body: ZH },
  en: { title: 'Getting started', body: EN },
}

export function welcomeFor(lang: string = i18next.language): { title: string; body: string } {
  return WELCOME[(LANGUAGES as readonly string[]).includes(lang) ? (lang as Language) : 'zh-TW']
}

/** 新增一篇「開始使用」，回傳節點 id。 */
export async function addWelcomePage(registry: DocRegistry, workspace: Y.Doc, lang?: string): Promise<string> {
  const { title, body } = welcomeFor(lang)
  const id = createNode(workspace, { kind: 'note', title })
  const doc = await registry.acquire(id)
  try {
    doc.getText('body').insert(0, body)
  } finally {
    registry.release(id)
  }
  return id
}

/** 工作區裡已經有的「開始使用」（不在垃圾桶裡的）。 */
export function findWelcomePage(tree: Map<string, TreeNode>, lang?: string): TreeNode | null {
  const node = findByTitle(tree, welcomeFor(lang).title)
  return node && node.kind === 'note' && !isInTrash(tree, node.id) ? node : null
}

/** 這些工作區剛建立，打開時要放「開始使用」（只在這個視窗、這次執行有效）。 */
export const needsWelcome = new Set<string>()
