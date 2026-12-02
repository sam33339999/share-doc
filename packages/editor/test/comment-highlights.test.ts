import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { commentHighlights, commentRangesOf, setActiveComment, setCommentRanges } from '../src/comment-highlights'
import { layoutToolbar, setToolbarFocus } from '../src/layout-toolbar'
import { markCommentedBlocks } from '../src/MarkdownPreview'
import { renderMarkdown } from '../src/render'

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})

function make(doc: string, extensions = [commentHighlights()]) {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  view = new EditorView({ parent, state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), ...extensions] }) })
  // 選取工具列只在編輯器有焦點時出現（測試環境不一定拿得到真正的焦點，直接送 effect）
  view.dispatch({ effects: setToolbarFocus.of(true) })
  return view
}

describe('留言的範圍', () => {
  it('標上底色；正在看的那個標深一點；空的範圍不標', () => {
    const v = make('第一段很重要。\n第二段')
    v.dispatch({ effects: [setCommentRanges.of([{ id: 'a', from: 0, to: 3 }, { id: 'b', from: 8, to: 11 }, { id: 'c', from: 5, to: 5 }]), setActiveComment.of('b')] })
    const marks = [...v.contentDOM.querySelectorAll<HTMLElement>('.cm-sd-comment')]
    expect(marks.map((m) => [m.dataset.commentId, m.textContent, m.classList.contains('cm-sd-comment-active')])).toEqual([
      ['a', '第一段', false],
      ['b', '第二段', true],
    ])
  })

  it('還沒收到新的範圍之前，跟著修改移動', () => {
    const v = make('前面 重點 後面')
    v.dispatch({ effects: setCommentRanges.of([{ id: 'a', from: 3, to: 5 }]) })
    v.dispatch({ changes: { from: 0, insert: '新的' } })
    expect(commentRangesOf(v)).toEqual([{ id: 'a', from: 5, to: 7 }])
    expect(v.contentDOM.querySelector('.cm-sd-comment')!.textContent).toBe('重點')
  })

  it('點底色：告訴外面是哪個討論串（游標照樣移動）', () => {
    const onOpen = vi.fn()
    const v = make('重點', [commentHighlights({ onOpen })])
    v.dispatch({ effects: setCommentRanges.of([{ id: 'a', from: 0, to: 2 }]) })
    v.contentDOM.querySelector<HTMLElement>('.cm-sd-comment')!.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }))
    expect(onOpen).toHaveBeenCalledWith(v, 'a')
  })
})

describe('工具列的留言按鈕', () => {
  const labels = {
    selected: (n: number) => `已選 ${n}`, block: '區塊', left: '左', center: '中', right: '右', row: (n: number) => `${n} 欄`, rowNeedsTwo: '兩個',
  }

  it('有 comment 才有按鈕；按了收到選取的範圍', () => {
    const run = vi.fn()
    const v = make('要留言的字', [layoutToolbar({ ...labels, comment: { label: '留言', run } })])
    v.dispatch({ selection: EditorSelection.range(0, 3) })
    const button = document.querySelector<HTMLElement>('[data-testid="toolbar-comment"]')!
    expect(button.title).toBe('留言')
    button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    expect(run).toHaveBeenCalledWith(v, 0, 3)
  })

  it('編輯器沒有焦點時不顯示（不然會一直浮著，蓋住留言、通知的面板）', () => {
    const v = make('要留言的字', [layoutToolbar({ ...labels, comment: { label: '留言', run: () => {} } })])
    v.dispatch({ selection: EditorSelection.range(0, 3) })
    expect(document.querySelector('[data-testid="layout-toolbar"]')).not.toBeNull()
    v.dispatch({ effects: setToolbarFocus.of(false) })
    expect(document.querySelector('[data-testid="layout-toolbar"]')).toBeNull()
    v.dispatch({ effects: setToolbarFocus.of(true) })
    expect(document.querySelector('[data-testid="layout-toolbar"]')).not.toBeNull()
  })

  it('沒有 comment：沒有按鈕', () => {
    const v = make('第一段', [layoutToolbar(labels)])
    v.dispatch({ selection: EditorSelection.range(0, 2) })
    expect(document.querySelector('[data-testid="toolbar-comment"]')).toBeNull()
  })
})

describe('預覽：有留言的區塊', () => {
  it('留言開頭所在的頂層區塊（多行的段落、清單也算）', () => {
    const el = document.createElement('div')
    el.innerHTML = renderMarkdown('# 標題\n\n第一行\n第二行\n\n- 一\n- 二\n\n最後')
    markCommentedBlocks(el, [3, 6])
    expect([...el.querySelectorAll('.sd-commented')].map((e) => e.tagName)).toEqual(['P', 'UL'])
    markCommentedBlocks(el, [])
    expect(el.querySelectorAll('.sd-commented')).toHaveLength(0)
  })
})
