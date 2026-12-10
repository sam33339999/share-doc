import { CompletionContext, completionStatus, currentCompletions, type Completion, type CompletionResult } from '@codemirror/autocomplete'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { wikilinkAutocomplete } from '../src/wikilink-complete'
import { sourceMode } from '../src/source-mode'
import { CONTAINER_KINDS, type ContainerKind } from '../src/layout'
import { insertSlashCommand, SLASH_COMMANDS, slashCommands, slashCompletion, type SlashCommandId, type SlashCommandLabels } from '../src/slash-commands'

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

function make(doc: string, cursor = doc.length, extra: Extension[] = []) {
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

/**
 * 每個指令在空白文件選了之後插入的內容，`‸` 是游標位置。
 * 型別是 Record<SlashCommandId, …>：SLASH_COMMANDS 加了新指令卻沒寫這裡，typecheck 就會失敗。
 */
const INSERTS: Record<SlashCommandId, string> = {
  h1: '# ‸',
  h2: '## ‸',
  h3: '### ‸',
  bullet: '- ‸',
  numbered: '1. ‸',
  todo: '- [ ] ‸',
  quote: '> ‸',
  code: '```‸\n\n```',
  mermaid: '```mermaid\n‸\n```',
  table: '| ‸ |  |\n| --- | --- |\n|  |  |',
  divider: '---\n‸',
  lineBreak: '<br>‸',
  embed: '![[‸]]',
  flashcard: '‸ :: ',
  left: ':::left\n‸\n:::',
  center: ':::center\n‸\n:::',
  right: ':::right\n‸\n:::',
  row: ':::row\n‸\n|||\n\n:::',
  group: ':::block\n‸\n:::',
  wikilink: '[[‸]]',
  rowlink: '[[‸]]',
  giftime: '[[‸#t=]]',
  link: '[‸]()',
  image: '![‸|300]()',
  bold: '**‸**',
  italic: '*‸*',
  strike: '~~‸~~',
  inlineCode: '`‸`',
  cloze: '{{‸}}',
  underline: '<u>‸</u>',
  highlight: '<mark>‸</mark>',
  color: '<span style="color: #d44c47">‸</span>',
}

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

  /**
   * 每種 `:::` 容器在 `/` 選單裡對應的指令。型別是 Record<ContainerKind, …>：
   * layout.ts 加了新的容器種類卻沒有對應的 `/` 指令，typecheck 就會失敗。
   */
  const CONTAINER_COMMANDS: Record<ContainerKind, SlashCommandId> = { left: 'left', center: 'center', right: 'right', row: 'row', block: 'group' }

  it.each(CONTAINER_KINDS)('容器 :::%s 在 / 選單裡有對應的指令', (kind) => {
    const cmd = SLASH_COMMANDS.find((c) => c.id === CONTAINER_COMMANDS[kind])!
    expect(cmd.template.split('\n')[0]).toBe(`:::${kind}`)
  })

  it('每個指令都有寫預期的插入結果', () => {
    expect(Object.keys(INSERTS).sort()).toEqual(SLASH_COMMANDS.map((c) => c.id).sort())
  })

  it.each(SLASH_COMMANDS.map((c) => c.id))('%s：插入的內容和游標位置', (id) => {
    const v = make('/')
    pick(v, id)
    const want = INSERTS[id]
    const at = want.indexOf('‸')
    expect(v.state.doc.toString()).toBe(want.slice(0, at) + want.slice(at + 1))
    expect(cursor(v)).toBe(at)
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
    const v = make('/wiki', 5, wikilinkAutocomplete({ linkCandidates: () => [{ title: '首頁', kind: 'note' }, { title: '筆記', kind: 'note' }] }))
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

describe('不經過 / 選單直接插入（指令面板的「插入」）', () => {
  it.each(SLASH_COMMANDS.map((c) => c.id))('%s：在空白文件插入的內容和游標位置跟 / 選單一樣', (id) => {
    const v = make('')
    expect(insertSlashCommand(v, id)).toBe(true)
    const want = INSERTS[id]
    const at = want.indexOf('‸')
    expect(v.state.doc.toString()).toBe(want.slice(0, at) + want.slice(at + 1))
    expect(cursor(v)).toBe(at)
  })

  it('行尾有文字時，區塊語法另起一段；行內語法就地插入', () => {
    const a = make('段落')
    insertSlashCommand(a, 'h2')
    expect(a.state.doc.toString()).toBe('段落\n\n## ')
    a.destroy()
    const b = make('段落')
    insertSlashCommand(b, 'inlineCode')
    expect(b.state.doc.toString()).toBe('段落``')
    expect(cursor(b)).toBe(3)
  })

  it('有選取文字時插在選取的後面，不蓋掉', () => {
    const v = make('選取的字')
    v.dispatch({ selection: { anchor: 0, head: 2 } })
    insertSlashCommand(v, 'link')
    expect(v.state.doc.toString()).toBe('選取[]()的字')
  })

  it('唯讀的編輯器不插入', () => {
    const v = make('', 0, [EditorState.readOnly.of(true)])
    expect(insertSlashCommand(v, 'h1')).toBe(false)
    expect(v.state.doc.toString()).toBe('')
  })
})

describe('嵌入頁面（/ 選單）', () => {
  it('插入 ![[]]，接著列出頁面（跟 [[ 一樣，資料庫、「資料庫/」選列也在）；選了補上 ]]', async () => {
    const v = make('/embed', 6, wikilinkAutocomplete({
      linkCandidates: () => [{ title: '首頁', kind: 'note' }, { title: '任務', kind: 'database' }, { title: '儀表板', kind: 'html' }],
      rowCandidates: () => ['寫報告'],
    }))
    pick(v, 'embed')
    expect(v.state.doc.toString()).toBe('![[]]')
    expect(cursor(v)).toBe(3)
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label).sort()).toEqual(['儀表板', '任務', '任務/', '首頁'].sort()))
    const { acceptCompletion, setSelectedCompletion } = await import('@codemirror/autocomplete')
    const i = currentCompletions(v.state).findIndex((c) => c.label === '儀表板')
    v.dispatch({ effects: setSelectedCompletion(i) })
    await vi.waitFor(() => {
      acceptCompletion(v)
      expect(v.state.doc.toString()).toBe('![[儀表板]]')
    })
  })

  it('一般的 [[ 還是列出所有頁面（HTML 頁面也在裡面）', async () => {
    const v = make('[[', 2, wikilinkAutocomplete({ linkCandidates: () => [{ title: '首頁', kind: 'note' }, { title: '儀表板', kind: 'html' }] }))
    const { startCompletion } = await import('@codemirror/autocomplete')
    startCompletion(v)
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label).sort()).toEqual(['首頁', '儀表板'].sort()))
  })
})

describe('連到資料列（/ 選單）', () => {
  it('插入 [[]]，游標在中間，接著跳出清單（有「資料庫/」可以選）', async () => {
    const v = make('/row', 4, wikilinkAutocomplete({ linkCandidates: () => [{ title: '任務', kind: 'database' }], rowCandidates: () => ['寫報告'] }))
    pick(v, 'rowlink')
    expect(v.state.doc.toString()).toBe('[[]]')
    expect(cursor(v)).toBe(2)
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label).sort()).toEqual(['任務', '任務/'].sort()))
  })
})

describe('GIF 時間點連結（/ 選單）', () => {
  it('插入 [[#t=]]，游標在 [[ 後面，接著列出頁面；選了頁面不會多補 ]]，Tab 跳到秒數', async () => {
    const v = make('/gif', 4, wikilinkAutocomplete({ linkCandidates: () => [{ title: '示範', kind: 'note' }] }))
    pick(v, 'giftime')
    expect(v.state.doc.toString()).toBe('[[#t=]]')
    expect(cursor(v)).toBe(2)
    const { acceptCompletion } = await import('@codemirror/autocomplete')
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toEqual(['示範']))
    await vi.waitFor(() => {
      acceptCompletion(v)
      expect(v.state.doc.toString()).toBe('[[示範#t=]]')
    })
    const { nextSnippetField } = await import('@codemirror/autocomplete')
    nextSnippetField(v)
    expect(cursor(v)).toBe('[[示範#t='.length)
  })
})

describe('和 [[ 自動完成並存', () => {
  it('同時掛 [[ 和 / 兩個來源不會衝突', () => {
    const v = make('[[', 2, wikilinkAutocomplete({ linkCandidates: () => [{ title: '首頁', kind: 'note' }] }))
    expect(v.state.languageDataAt('autocomplete', 2)).toHaveLength(2)
  })
})

describe('原始碼模式（沒有 live preview）', () => {
  const links = () =>
    wikilinkAutocomplete({ linkCandidates: () => [{ title: '首頁', kind: 'note' }, { title: '任務', kind: 'database' }], rowCandidates: () => ['寫報告'] })

  it('打 [[ 也會列出筆記和資料庫', async () => {
    const v = make('[[', 2, [sourceMode, links()])
    const { startCompletion } = await import('@codemirror/autocomplete')
    startCompletion(v)
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label).sort()).toEqual(['首頁', '任務', '任務/'].sort()))
  })

  it('/ 選單的「連到資料列」插入後接著跳出清單', async () => {
    const v = make('/row', 4, [sourceMode, links()])
    pick(v, 'rowlink')
    expect(v.state.doc.toString()).toBe('[[]]')
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label).sort()).toEqual(['任務', '任務/', '首頁'].sort()))
  })
})

describe('[[ 連到資料列：先選資料庫，再選列', () => {
  const opts = () =>
    wikilinkAutocomplete({
      linkCandidates: () => [
        { title: '首頁', kind: 'note' },
        { title: '任務', kind: 'database' },
        { title: 'A/B', kind: 'database' },
      ],
      rowCandidates: async (db) => (db === '任務' ? ['寫報告', '開會', '寫報告', ''] : db === 'A/B' ? ['列一'] : []),
      linkDetails: { database: '資料庫', pickRow: '選擇資料列', row: '資料列' },
    })
  const labelsOf = (v: EditorView) => currentCompletions(v.state).map((c) => c.label).sort()

  it('第一步：筆記、資料庫本身，以及「資料庫/」', async () => {
    const v = make('[[', 2, opts())
    const { startCompletion } = await import('@codemirror/autocomplete')
    startCompletion(v)
    await vi.waitFor(() => expect(labelsOf(v)).toEqual(['A/B', 'A/B/', '首頁', '任務', '任務/'].sort()))
  })

  it('選了「任務/」：插入 [[任務/，接著列出它的資料列（去掉重複和空白標題）；選了列就補上 ]]', async () => {
    const v = make('[[任', 3, opts())
    const { startCompletion, acceptCompletion, moveCompletionSelection, selectedCompletionIndex } = await import('@codemirror/autocomplete')
    startCompletion(v)
    await vi.waitFor(() => expect(labelsOf(v)).toContain('任務/'))
    // 選到「任務/」
    const want = currentCompletions(v.state).findIndex((c) => c.label === '任務/')
    while ((selectedCompletionIndex(v.state) ?? 0) < want) moveCompletionSelection(true)(v)
    // 清單剛打開時（interactionDelay 75ms 內）不接受選取
    await vi.waitFor(() => {
      acceptCompletion(v)
      expect(v.state.doc.toString()).toBe('[[任務/')
    })
    expect(cursor(v)).toBe(5)
    await vi.waitFor(() => expect(labelsOf(v)).toEqual(['寫報告', '開會'].sort()))

    // 直接打字篩選後接受
    v.dispatch({ changes: { from: 5, insert: '開' }, selection: { anchor: 6 }, userEvent: 'input.type' })
    await vi.waitFor(() => expect(labelsOf(v)).toEqual(['開會']))
    // 清單剛打開時（interactionDelay 75ms 內）不接受選取
    await vi.waitFor(() => {
      acceptCompletion(v)
      expect(v.state.doc.toString()).toBe('[[任務/開會]]')
    })
  })

  it('資料庫標題有 / 也找得到它的列；後面已經有 ]] 時不重複補', async () => {
    const v = make('[[A/B/]]', 6, opts())
    const { startCompletion, acceptCompletion } = await import('@codemirror/autocomplete')
    startCompletion(v)
    await vi.waitFor(() => expect(labelsOf(v)).toEqual(['列一']))
    // 清單剛打開時（interactionDelay 75ms 內）不接受選取
    await vi.waitFor(() => {
      acceptCompletion(v)
      expect(v.state.doc.toString()).toBe('[[A/B/列一]]')
    })
  })
})
