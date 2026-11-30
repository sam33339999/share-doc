import { CompletionContext, completionStatus, currentCompletions, type Completion, type CompletionResult } from '@codemirror/autocomplete'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { livePreview } from '../src/live-preview'
import { SLASH_COMMANDS, slashCommands, slashCompletion, type SlashCommandId, type SlashCommandLabels } from '../src/slash-commands'

const labels: SlashCommandLabels = {
  commands: Object.fromEntries(SLASH_COMMANDS.map((c) => [c.id, `zh-${c.id}`])) as Record<SlashCommandId, string>,
  sections: { basic: '基本', layout: '版面', inline: '文字格式' },
}
labels.commands.h1 = '標題 1'
labels.commands.todo = '待辦清單'

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})

function make(doc: string, cursor = doc.length, extra = [] as ReturnType<typeof livePreview>) {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: cursor },
      extensions: [markdown({ base: markdownLanguage, completeHTMLTags: false }), slashCommands(labels), ...extra],
    }),
  })
  ensureSyntaxTree(view.state, view.state.doc.length, 1000)
  return view
}

const source = slashCompletion(labels)
const query = (v: EditorView) => source(new CompletionContext(v.state, v.state.selection.main.head, false)) as CompletionResult | null

/** 模擬在選單裡選了某個指令。 */
function pick(v: EditorView, id: SlashCommandId) {
  const r = query(v)
  if (!r) throw new Error('沒有跳出選單')
  const opt = r.options[SLASH_COMMANDS.findIndex((c) => c.id === id)] as Completion
  ;(opt.apply as (view: EditorView, c: Completion, from: number, to: number) => void)(v, opt, r.from, v.state.selection.main.head)
}

const cursor = (v: EditorView) => v.state.selection.main.head

describe('slash 選單：什麼時候跳出來', () => {
  it('行首打 / 列出所有指令，有分組、右邊顯示語法', () => {
    const r = query(make('/'))!
    expect(r.from).toBe(1)
    expect(r.options).toHaveLength(SLASH_COMMANDS.length)
    const h1 = r.options[0]!
    expect(h1.displayLabel).toBe('標題 1')
    expect(h1.detail).toBe('#')
    expect(typeof h1.section === 'object' && h1.section.name).toBe('基本')
  })

  it('空白後面也可以', () => {
    expect(query(make('文字 /to'))?.from).toBe(4)
  })

  it('英文關鍵字也比對得到（label 含 keywords）', () => {
    const todo = query(make('/'))!.options.find((o) => o.displayLabel === '待辦清單')!
    expect(todo.label).toContain('todo')
    expect(todo.label).toContain('待辦清單')
  })

  it('網址、路徑裡的 / 不會跳出來', () => {
    expect(query(make('https://example.com'))).toBeNull()
    expect(query(make('a/b'))).toBeNull()
  })

  it('程式碼裡不會跳出來', () => {
    expect(query(make('```\n/usr', 7))).toBeNull()
    expect(query(make('看 `cd /tmp` 這裡', 9))).toBeNull()
    expect(query(make('    /indented'))).toBeNull()
  })
})

describe('slash 選單：選了之後', () => {
  it('標題：連 /h1 一起換成 # ，游標在後面', () => {
    const v = make('/h1')
    pick(v, 'h1')
    expect(v.state.doc.toString()).toBe('# ')
    expect(cursor(v)).toBe(2)
  })

  it('程式碼區塊：游標停在語言的位置', () => {
    const v = make('/code')
    pick(v, 'code')
    expect(v.state.doc.toString()).toBe('```\n\n```')
    expect(cursor(v)).toBe(3)
  })

  it('句子中間打區塊指令：另起一段，不留尾巴空白', () => {
    const v = make('文字 /todo')
    pick(v, 'todo')
    expect(v.state.doc.toString()).toBe('文字\n\n- [ ] ')
    expect(cursor(v)).toBe(v.state.doc.length)
  })

  it('分隔線：上一行有文字時先空一行，避免變成 setext 標題', () => {
    const v = make('段落\n/hr')
    pick(v, 'divider')
    expect(v.state.doc.toString()).toBe('段落\n\n---\n')
  })

  it('並排：插入兩欄的骨架，游標在第一欄', () => {
    const v = make('/row')
    pick(v, 'row')
    expect(v.state.doc.toString()).toBe(':::row\n\n|||\n\n:::')
    expect(cursor(v)).toBe(7)
  })

  it('行內格式：就地插入，不換行', () => {
    const v = make('這是 /bold')
    pick(v, 'bold')
    expect(v.state.doc.toString()).toBe('這是 ****')
    expect(cursor(v)).toBe(5)
  })

  it('連到頁面：插入 [[]] 後接著跳出頁面清單', async () => {
    const v = make('/wiki', 5, livePreview({ linkCandidates: () => ['首頁', '筆記'] }))
    pick(v, 'wikilink')
    expect(v.state.doc.toString()).toBe('[[]]')
    expect(cursor(v)).toBe(2)
    await vi.waitFor(() => {
      expect(completionStatus(v.state)).toBe('active')
      // 順序由 CodeMirror 用 localeCompare 決定，會跟著系統語系變（zh-TW 依筆畫、en-US 依碼位），所以不比順序
      expect(currentCompletions(v.state).map((c) => c.label).sort()).toEqual(['首頁', '筆記'].sort())
    })
  })
})

describe('和 live preview 並存', () => {
  it('同時掛 [[ 和 / 兩個來源不會衝突', () => {
    const v = make('[[', 2, livePreview({ linkCandidates: () => ['首頁'] }))
    expect(v.state.languageDataAt('autocomplete', 2)).toHaveLength(2)
  })
})
