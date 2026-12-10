// Slash 選單：在行首或空白後面打 `/`，列出所有支援的 Markdown 語法和版面指令，選了就插入範本。
// 清單本身就是「目前支援哪些輸入」的說明：右邊顯示對應的語法，學會之後也可以直接打。
import {
  autocompletion,
  snippet,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSection,
} from '@codemirror/autocomplete'
import { syntaxTree } from '@codemirror/language'
import { EditorState, type Extension } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { SyntaxNode } from '@lezer/common'

export type SlashSection = 'basic' | 'layout' | 'inline'

export interface SlashCommand {
  id: string
  section: SlashSection
  /** 英文關鍵字：不管介面是哪個語言，都可以打 `/h1`、`/table` 找到。 */
  keywords: string
  /** 右邊顯示的語法提示。 */
  syntax: string
  /** `snippet()` 範本：`${}` 是游標位置，有多個時按 Tab 跳到下一個。 */
  template: string
  /** 區塊語法：`/` 前面已經有文字時，另起一個段落再插入。 */
  block: boolean
  /** 前一行有文字時要先空一行（`---` 會把上一行變成標題、表格不能打斷段落、版面容器要獨立）。 */
  blankBefore?: boolean
  /** 插入後馬上再開一次自動完成（`[[` 接著選頁面）。 */
  reopen?: boolean
}

const FENCE = '```'

export const SLASH_COMMANDS = [
  { id: 'h1', section: 'basic', keywords: 'h1 heading title', syntax: '#', template: '# ${}', block: true },
  { id: 'h2', section: 'basic', keywords: 'h2 heading', syntax: '##', template: '## ${}', block: true },
  { id: 'h3', section: 'basic', keywords: 'h3 heading', syntax: '###', template: '### ${}', block: true },
  { id: 'bullet', section: 'basic', keywords: 'bullet list ul', syntax: '-', template: '- ${}', block: true },
  { id: 'numbered', section: 'basic', keywords: 'numbered ordered list ol', syntax: '1.', template: '1. ${}', block: true },
  { id: 'todo', section: 'basic', keywords: 'todo task checkbox', syntax: '- [ ]', template: '- [ ] ${}', block: true },
  { id: 'quote', section: 'basic', keywords: 'quote blockquote', syntax: '>', template: '> ${}', block: true },
  { id: 'code', section: 'basic', keywords: 'code fence', syntax: FENCE, template: `${FENCE}\${}\n\${}\n${FENCE}`, block: true },
  { id: 'mermaid', section: 'basic', keywords: 'mermaid diagram chart', syntax: `${FENCE}mermaid`, template: `${FENCE}mermaid\n\${}\n${FENCE}`, block: true },
  {
    id: 'table', section: 'basic', keywords: 'table grid', syntax: '| |',
    template: '| ${} | ${} |\n| --- | --- |\n| ${} | ${} |', block: true, blankBefore: true,
  },
  { id: 'divider', section: 'basic', keywords: 'divider hr rule line', syntax: '---', template: '---\n${}', block: true, blankBefore: true },
  // 嵌入筆記、HTML 頁面、資料庫、資料列（見 embed.ts）；`|400` 是高度。插入後接著列出頁面（跟 [[ 一樣）
  { id: 'embed', section: 'basic', keywords: 'embed note html page database row iframe sandbox', syntax: '![[頁面|高]]', template: '![[${}]]', block: true, reopen: true },
  // 複習卡片（見 @share-doc/model 的 cards.ts）：寫在筆記裡，「複習」頁會自動排進去
  { id: 'flashcard', section: 'basic', keywords: 'flashcard card question answer review memory anki srs quiz', syntax: '問題 :: 答案', template: '${} :: ${}', block: true },
  { id: 'left', section: 'layout', keywords: 'left align', syntax: ':::left', template: ':::left\n${}\n:::', block: true, blankBefore: true },
  { id: 'center', section: 'layout', keywords: 'center align', syntax: ':::center', template: ':::center\n${}\n:::', block: true, blankBefore: true },
  { id: 'right', section: 'layout', keywords: 'right align', syntax: ':::right', template: ':::right\n${}\n:::', block: true, blankBefore: true },
  { id: 'row', section: 'layout', keywords: 'row columns side', syntax: ':::row', template: ':::row\n${}\n|||\n${}\n:::', block: true, blankBefore: true },
  { id: 'group', section: 'layout', keywords: 'block group', syntax: ':::block', template: ':::block\n${}\n:::', block: true, blankBefore: true },
  { id: 'wikilink', section: 'inline', keywords: 'wikilink page link', syntax: '[[ ]]', template: '[[${}]]', block: false, reopen: true },
  {
    id: 'rowlink', section: 'inline', keywords: 'row record database link', syntax: '[[資料庫/列]]', template: '[[${}]]', block: false, reopen: true,
  },
  {
    id: 'giftime', section: 'inline', keywords: 'gif time timestamp frame moment link', syntax: '[[筆記#t=秒]]', template: '[[${}#t=${}]]', block: false,
    reopen: true,
  },
  { id: 'link', section: 'inline', keywords: 'link url', syntax: '[ ]( )', template: '[${}](${})', block: false },
  {
    // 圖片和 GIF，說明後面的 `|300` 是寬度（也可以拖曳圖片右下角調整，見 image-size.ts）
    id: 'image', section: 'inline', keywords: 'image picture photo gif img size resize width', syntax: '![ |寬](網址)',
    template: '![${1}|${2:300}](${3})', block: false,
  },
  { id: 'bold', section: 'inline', keywords: 'bold strong', syntax: '**', template: '**${}**', block: false },
  { id: 'italic', section: 'inline', keywords: 'italic emphasis', syntax: '*', template: '*${}*', block: false },
  { id: 'strike', section: 'inline', keywords: 'strike strikethrough', syntax: '~~', template: '~~${}~~', block: false },
  // 底線、螢光筆、文字顏色：Markdown 沒有，用少數幾個 HTML 標籤（見 inline-html.ts）。選取文字後的工具列也能套用
  { id: 'underline', section: 'inline', keywords: 'underline', syntax: '<u>', template: '<u>${}</u>', block: false },
  { id: 'highlight', section: 'inline', keywords: 'highlight mark marker', syntax: '<mark>', template: '<mark>${}</mark>', block: false },
  {
    id: 'color', section: 'inline', keywords: 'color colour text red', syntax: '<span style="color">',
    template: '<span style="color: #d44c47">${}</span>', block: false,
  },
  // 換行；表格的格子裡只能這樣換行（表格一列只能寫一行）
  { id: 'lineBreak', section: 'inline', keywords: 'br line break newline table cell multiline', syntax: '<br>', template: '<br>${}', block: false },
  { id: 'inlineCode', section: 'inline', keywords: 'inline code', syntax: '`', template: '`${}`', block: false },
  { id: 'cloze', section: 'inline', keywords: 'cloze blank fill flashcard card review memory anki srs', syntax: '{{答案}}', template: '{{${}}}', block: false },
] as const satisfies readonly SlashCommand[]

export type SlashCommandId = (typeof SLASH_COMMANDS)[number]['id']

/** 每個指令的圖示（lucide 的 SVG 路徑；editor 套件不依賴 React，所以直接放路徑）。 */
const ICONS: Record<SlashCommandId, string> = {
  h1: '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="m17 12 3-2v8"/>',
  h2: '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M21 18h-4c0-4 4-3 4-6 0-1.5-2-2.5-4-1"/>',
  h3: '<path d="M4 12h8"/><path d="M4 18V6"/><path d="M12 18V6"/><path d="M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2"/><path d="M17 17.5c2 1.5 4 .3 4-1.5a2 2 0 0 0-2-2"/>',
  bullet: '<path d="M3 5h.01"/><path d="M3 12h.01"/><path d="M3 19h.01"/><path d="M8 5h13"/><path d="M8 12h13"/><path d="M8 19h13"/>',
  numbered: '<path d="M11 5h10"/><path d="M11 12h10"/><path d="M11 19h10"/><path d="M4 4h1v5"/><path d="M4 9h2"/><path d="M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02"/>',
  todo: '<path d="M21 10.656V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12.344"/><path d="m9 11 3 3L22 4"/>',
  quote: '<path d="M17 5H3"/><path d="M21 12H8"/><path d="M21 19H8"/><path d="M3 12v7"/>',
  code: '<path d="m10 9-3 3 3 3"/><path d="m14 15 3-3-3-3"/><rect x="3" y="3" width="18" height="18" rx="2"/>',
  mermaid: '<rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/>',
  table: '<path d="M12 3v18"/><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  divider: '<path d="M5 12h14"/>',
  lineBreak: '<path d="M20 4v7a4 4 0 0 1-4 4H4"/><path d="m9 10-5 5 5 5"/>',
  embed: '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="M10 12.5 8 15l2 2.5"/><path d="m14 12.5 2 2.5-2 2.5"/>',
  flashcard: '<rect width="18" height="14" x="3" y="5" rx="2"/><path d="M7 10h4"/><path d="M7 14h10"/>',
  cloze: '<path d="M4 7V5a1 1 0 0 1 1-1h2"/><path d="M4 17v2a1 1 0 0 0 1 1h2"/><path d="M20 7V5a1 1 0 0 0-1-1h-2"/><path d="M20 17v2a1 1 0 0 1-1 1h-2"/><path d="M8 12h8"/>',
  left: '<path d="M21 5H3"/><path d="M15 12H3"/><path d="M17 19H3"/>',
  center: '<path d="M21 5H3"/><path d="M17 12H7"/><path d="M19 19H5"/>',
  right: '<path d="M21 5H3"/><path d="M21 12H9"/><path d="M21 19H7"/>',
  row: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M12 3v18"/>',
  group: '<path d="M5 3a2 2 0 0 0-2 2"/><path d="M19 3a2 2 0 0 1 2 2"/><path d="M21 19a2 2 0 0 1-2 2"/><path d="M5 21a2 2 0 0 1-2-2"/><path d="M9 3h1"/><path d="M9 21h1"/><path d="M14 3h1"/><path d="M14 21h1"/><path d="M3 9v1"/><path d="M21 9v1"/><path d="M3 14v1"/><path d="M21 14v1"/>',
  wikilink: '<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M14 2v5a1 1 0 0 0 1 1h5"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  rowlink: '<path d="M12 3v18"/><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  giftime: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  bold: '<path d="M6 12h9a4 4 0 010 8H7a1 1 0 01-1-1V5a1 1 0 011-1h7a4 4 0 010 8"/>',
  italic: '<line x1="19" x2="10" y1="4" y2="4"/><line x1="14" x2="5" y1="20" y2="20"/><line x1="15" x2="9" y1="4" y2="20"/>',
  strike: '<path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" x2="20" y1="12" y2="12"/>',
  inlineCode: '<path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/>',
  underline: '<path d="M6 4v6a6 6 0 0 0 12 0V4"/><line x1="4" x2="20" y1="20" y2="20"/>',
  highlight: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
  color: '<path d="m4 20 6-16h4l6 16"/><path d="M7 14h10"/>',
}

export interface SlashCommandLabels {
  commands: Record<SlashCommandId, string>
  sections: Record<SlashSection, string>
}

/** 這些節點裡的 `/` 是內容（路徑、註解…），不跳選單。 */
const CODE_NODES = new Set(['FencedCode', 'CodeBlock', 'InlineCode', 'CodeText', 'HTMLBlock', 'CommentBlock', 'Comment'])

function inCode(state: EditorState, pos: number) {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (CODE_NODES.has(n.name)) return true
  }
  return false
}

/**
 * 把指令的範本插入 from–to（取代這一段）。區塊語法前面已經有文字時，另起一個段落。
 * `/` 選單和指令面板（Ctrl+K 的「插入」）共用。
 */
function insertTemplate(view: EditorView, cmd: SlashCommand, from: number, to: number, completion: Completion | null) {
  const { state } = view
  const line = state.doc.lineAt(from)
  let template = cmd.template
  if (cmd.block) {
    const before = state.sliceDoc(line.from, from)
    if (before.trim()) {
      // 「文字 /todo」：前面的空白一起換掉，在下面另起一段
      from = line.from + before.trimEnd().length
      template = `\n\n${template}`
    }
    else if (cmd.blankBefore && line.number > 1 && state.doc.line(line.number - 1).text.trim()) template = `\n${template}`
  }
  // snippet 的型別要求 Completion，實際上沒有選單項目時傳 null 就好（只用來標註是哪個選項）
  snippet(template)(view, completion as Completion, from, to)
  if (cmd.reopen) startCompletion(view)
}

function apply(cmd: SlashCommand) {
  // from 是 `/` 後面一格（CompletionResult.from）；連 `/` 一起取代。
  return (view: EditorView, completion: Completion, after: number, to: number) => insertTemplate(view, cmd, after - 1, to, completion)
}

/**
 * 不經過 `/` 選單，直接在游標插入某個指令的範本：指令面板（Ctrl+K）的「插入」用。
 * 跟從選單選一樣：游標放在第一格，Tab 跳下一格，`[[`、嵌入接著列出頁面。有選取文字時插在選取的後面，不會蓋掉選取的文字。
 */
export function insertSlashCommand(view: EditorView, id: SlashCommandId): boolean {
  if (view.state.readOnly) return false
  const cmd = SLASH_COMMANDS.find((c) => c.id === id)
  if (!cmd) return false
  const at = view.state.selection.main.to
  insertTemplate(view, cmd, at, at, null)
  return true
}

/** 選單項目 → 指令 id（畫圖示用）。 */
const commandOf = new WeakMap<Completion, SlashCommandId>()

function renderIcon(completion: Completion): Node | null {
  const id = commandOf.get(completion)
  if (!id) return null
  const box = document.createElement('div')
  box.className = 'cm-sd-slash-icon'
  box.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[id]}</svg>`
  return box
}

export function slashCompletion(labels: SlashCommandLabels) {
  const sections: Record<SlashSection, CompletionSection> = {
    basic: { name: labels.sections.basic, rank: 0 },
    layout: { name: labels.sections.layout, rank: 1 },
    inline: { name: labels.sections.inline, rank: 2 },
  }
  const options: Completion[] = SLASH_COMMANDS.map((cmd, i) => {
    const title = labels.commands[cmd.id]
    const option: Completion = {
      // 比對用：中文名稱和英文關鍵字都能找到；畫面上只顯示 displayLabel。
      label: `${title} ${cmd.keywords}`,
      displayLabel: title,
      detail: cmd.syntax,
      section: sections[cmd.section],
      // 沒打字時照清單的順序排
      sortText: String(i).padStart(2, '0'),
      apply: apply(cmd),
    }
    commandOf.set(option, cmd.id)
    return option
  })
  return (ctx: CompletionContext): CompletionResult | null => {
    const m = ctx.matchBefore(/(?:^|\s)\/[\p{L}\p{N}_-]*$/u)
    if (!m) return null
    const from = m.text.startsWith('/') ? m.from : m.from + 1
    if (inCode(ctx.state, from)) return null
    return { from: from + 1, options, validFor: /^[\p{L}\p{N}_-]*$/u, filter: true }
  }
}

/** 加進任何模式的編輯器（原始碼、混合、分割）都可以用。 */
export function slashCommands(labels: SlashCommandLabels): Extension {
  // 只建一次：autocomplete 用函式的 identity 辨認來源
  const data = [{ autocomplete: slashCompletion(labels) }]
  return [
    // 不用 CodeMirror 預設的小圖示，改成每個指令自己的圖示（樣式在 theme.ts）
    autocompletion({ icons: false, addToOptions: [{ render: renderIcon, position: 20 }] }),
    EditorState.languageData.of(() => data),
  ]
}
