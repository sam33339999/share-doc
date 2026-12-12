import { completionStatus, currentCompletions } from '@codemirror/autocomplete'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { yCollab } from 'y-codemirror.next'
import * as Y from 'yjs'
import { SLASH_COMMANDS, slashCommands, type SlashCommandId, type SlashCommandLabels } from '../src/slash-commands'
import { sourceMode } from '../src/source-mode'
import { runTouchAction, toggleTaskLine, TOUCH_ACTIONS } from '../src/touch-actions'
import { wikilinkAutocomplete } from '../src/wikilink-complete'

const labels: SlashCommandLabels = {
  commands: Object.fromEntries(SLASH_COMMANDS.map((c) => [c.id, `zh-${c.id}`])) as Record<SlashCommandId, string>,
  sections: { basic: '基本', layout: '版面', inline: '文字格式' },
}

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})

/** 跟 App 一樣：正文綁在 Y.Text，復原交給 Y.UndoManager。 */
function make(doc: string, cursor = doc.length, readOnly = false) {
  const text = new Y.Doc().getText('body')
  text.insert(0, doc)
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: cursor },
      extensions: [
        markdown({ base: markdownLanguage, completeHTMLTags: false }),
        yCollab(text, null, { undoManager: new Y.UndoManager(text) }),
        sourceMode,
        slashCommands(labels),
        wikilinkAutocomplete({ linkCandidates: () => [{ title: '目標', kind: 'note' }] }),
        readOnly ? EditorState.readOnly.of(true) : [],
      ],
    }),
  })
  return view
}

const text = () => view!.state.doc.toString()
const cursor = () => view!.state.selection.main.head
const menu = () => vi.waitFor(() => expect(completionStatus(view!.state)).toBe('active'))

describe('這一行切換成待辦事項', () => {
  it('一般的行 → 待辦（保留縮排）', () => {
    expect(toggleTaskLine('買牛奶')).toEqual({ text: '- [ ] 買牛奶', shift: 6 })
    expect(toggleTaskLine('  買牛奶')).toEqual({ text: '  - [ ] 買牛奶', shift: 6 })
    expect(toggleTaskLine('')).toEqual({ text: '- [ ] ', shift: 6 })
  })

  it('清單項目 → 待辦', () => {
    expect(toggleTaskLine('- 買牛奶')).toEqual({ text: '- [ ] 買牛奶', shift: 4 })
    expect(toggleTaskLine('  1. 買牛奶')).toEqual({ text: '  1. [ ] 買牛奶', shift: 4 })
  })

  it('已經是待辦 → 拿掉核取方塊，留下清單項目（勾過的也是）', () => {
    expect(toggleTaskLine('- [ ] 買牛奶')).toEqual({ text: '- 買牛奶', shift: -4 })
    expect(toggleTaskLine('  * [x] 買牛奶')).toEqual({ text: '  * 買牛奶', shift: -4 })
  })
})

describe('鍵盤上方的按鈕', () => {
  it('每個動作都做得了（清單和實作沒有對不上）', () => {
    for (const a of TOUCH_ACTIONS) {
      make('一行字')
      expect(() => runTouchAction(view!, a), a).not.toThrow()
      view!.destroy()
      view = null
    }
  })

  it('/：打出 / 並叫出選單；前面有字先補空白', async () => {
    make('')
    runTouchAction(view!, 'slash')
    expect(text()).toBe('/')
    await menu()
    expect(currentCompletions(view!.state).length).toBe(SLASH_COMMANDS.length)

    view!.destroy()
    make('寫到一半')
    runTouchAction(view!, 'slash')
    expect(text()).toBe('寫到一半 /')
    await menu()
  })

  it('[[：打出 [[ 並列出頁面', async () => {
    make('看 ')
    runTouchAction(view!, 'link')
    expect(text()).toBe('看 [[')
    await menu()
    expect(currentCompletions(view!.state).map((c) => c.label)).toEqual(['目標'])
  })

  it('待辦：游標跟著字走；再按一次拿掉', () => {
    make('買牛奶', 2)
    runTouchAction(view!, 'task')
    expect(text()).toBe('- [ ] 買牛奶')
    expect(cursor()).toBe(8) // 還在「買牛」後面
    runTouchAction(view!, 'task')
    expect(text()).toBe('- 買牛奶')
    expect(cursor()).toBe(4)
  })

  it('待辦：選了好幾行就每一行都切換', () => {
    make('甲\n乙\n丙')
    view!.dispatch({ selection: { anchor: 0, head: 3 } })
    runTouchAction(view!, 'task')
    expect(text()).toBe('- [ ] 甲\n- [ ] 乙\n丙')
  })

  it('縮排、減少縮排', () => {
    make('- 項目')
    runTouchAction(view!, 'indent')
    expect(text()).toBe('  - 項目')
    runTouchAction(view!, 'outdent')
    expect(text()).toBe('- 項目')
  })

  it('復原、重做（Y.UndoManager）', () => {
    make('原本')
    view!.dispatch({ changes: { from: 2, insert: '加的字' } })
    expect(text()).toBe('原本加的字')
    runTouchAction(view!, 'undo')
    expect(text()).toBe('原本')
    runTouchAction(view!, 'redo')
    expect(text()).toBe('原本加的字')
  })

  it('唯讀的編輯器什麼都不做', () => {
    make('不能改', 0, true)
    for (const a of TOUCH_ACTIONS) expect(runTouchAction(view!, a), a).toBe(false)
    expect(text()).toBe('不能改')
  })
})
