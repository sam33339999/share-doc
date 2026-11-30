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
  { id: 'center', section: 'layout', keywords: 'center align', syntax: ':::center', template: ':::center\n${}\n:::', block: true, blankBefore: true },
  { id: 'right', section: 'layout', keywords: 'right align', syntax: ':::right', template: ':::right\n${}\n:::', block: true, blankBefore: true },
  { id: 'row', section: 'layout', keywords: 'row columns side', syntax: ':::row', template: ':::row\n${}\n|||\n${}\n:::', block: true, blankBefore: true },
  { id: 'group', section: 'layout', keywords: 'block group', syntax: ':::block', template: ':::block\n${}\n:::', block: true, blankBefore: true },
  { id: 'wikilink', section: 'inline', keywords: 'wikilink page link', syntax: '[[ ]]', template: '[[${}]]', block: false, reopen: true },
  { id: 'link', section: 'inline', keywords: 'link url', syntax: '[ ]( )', template: '[${}](${})', block: false },
  { id: 'bold', section: 'inline', keywords: 'bold strong', syntax: '**', template: '**${}**', block: false },
  { id: 'italic', section: 'inline', keywords: 'italic emphasis', syntax: '*', template: '*${}*', block: false },
  { id: 'strike', section: 'inline', keywords: 'strike strikethrough', syntax: '~~', template: '~~${}~~', block: false },
  { id: 'inlineCode', section: 'inline', keywords: 'inline code', syntax: '`', template: '`${}`', block: false },
] as const satisfies readonly SlashCommand[]

export type SlashCommandId = (typeof SLASH_COMMANDS)[number]['id']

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

function apply(cmd: SlashCommand) {
  // from 是 `/` 後面一格（CompletionResult.from）；連 `/` 一起取代。
  return (view: EditorView, completion: Completion, after: number, to: number) => {
    const { state } = view
    let from = after - 1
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
    snippet(template)(view, completion, from, to)
    if (cmd.reopen) startCompletion(view)
  }
}

export function slashCompletion(labels: SlashCommandLabels) {
  const sections: Record<SlashSection, CompletionSection> = {
    basic: { name: labels.sections.basic, rank: 0 },
    layout: { name: labels.sections.layout, rank: 1 },
    inline: { name: labels.sections.inline, rank: 2 },
  }
  const options: Completion[] = SLASH_COMMANDS.map((cmd, i) => {
    const title = labels.commands[cmd.id]
    return {
      // 比對用：中文名稱和英文關鍵字都能找到；畫面上只顯示 displayLabel。
      label: `${title} ${cmd.keywords}`,
      displayLabel: title,
      detail: cmd.syntax,
      section: sections[cmd.section],
      // 沒打字時照清單的順序排
      sortText: String(i).padStart(2, '0'),
      apply: apply(cmd),
    }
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
  return [autocompletion(), EditorState.languageData.of(() => data)]
}
