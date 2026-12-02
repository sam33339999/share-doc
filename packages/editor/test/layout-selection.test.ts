import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it } from 'vitest'
import { parseLayoutTree } from '../src/layout'
import { blocksInRange, rowFromRange, setAlign, wrapRange } from '../src/layout-commands'
import { layoutToolbar, setToolbarFocus } from '../src/layout-toolbar'
import { renderMarkdown } from '../src/render'

const labels = {
  selected: (n: number) => `已選 ${n} 個區塊`,
  block: '包成區塊',
  left: '靠左',
  center: '置中',
  right: '靠右',
  row: (n: number) => `並排成 ${n} 欄`,
  rowNeedsTwo: '至少 2 個',
}

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})
function make(doc: string) {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  view = new EditorView({ parent, state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), layoutToolbar(labels)] }) })
  ensureSyntaxTree(view.state, view.state.doc.length, 1000)
  // 工具列只在編輯器有焦點時出現（測試環境不一定拿得到真正的焦點，直接送 effect）
  view.dispatch({ effects: setToolbarFocus.of(true) })
  return view
}
const range = (v: EditorView, a: string, b: string) => {
  const d = v.state.doc.toString()
  return [d.indexOf(a), d.indexOf(b) + b.length] as const
}

describe(':::block 區塊', () => {
  it('解析與渲染', () => {
    expect(parseLayoutTree(':::block\n# 標題\n說明\n:::')[0]).toMatchObject({ type: 'block' })
    const el = document.createElement('div')
    el.innerHTML = renderMarkdown(':::row\n:::block\n# 標題\n說明\n:::\n|||\n右\n:::')
    const cols = el.querySelectorAll('.sd-row > .sd-col')
    expect(cols).toHaveLength(2)
    expect(cols[0]!.querySelector('.sd-block h1')?.textContent).toBe('標題')
  })
})

describe('選取範圍', () => {
  it('找出選取涵蓋的區塊（容器算一個）', () => {
    const v = make('甲\n\n:::center\n乙\n:::\n\n丙\n\n丁')
    const [a, b] = range(v, '甲', '丙')
    expect(blocksInRange(v.state, a, b).map((x) => x.kind)).toEqual(['md', 'center', 'md'])
  })

  it('包成區塊後再和其他區塊並排：整組算一欄', () => {
    const v = make('# 標題\n\n說明文字\n\n![圖](blob:x)\n\n右邊的內容')
    let [a, b] = range(v, '# 標題', '![圖](blob:x)')
    wrapRange(v, a, b, 'block')
    expect(v.state.doc.toString()).toBe(':::block\n# 標題\n\n說明文字\n\n![圖](blob:x)\n:::\n\n右邊的內容')
    // 包好之後整個容器被選取，可以直接延伸選取再並排
    ;[a, b] = range(v, ':::block', '右邊的內容')
    rowFromRange(v, a, b)
    expect(v.state.doc.toString()).toBe(':::row\n:::block\n# 標題\n\n說明文字\n\n![圖](blob:x)\n:::\n|||\n右邊的內容\n:::')
    const tree = parseLayoutTree(v.state.doc.toString())
    expect(tree[0]).toMatchObject({ type: 'row' })
    if (tree[0]!.type === 'row') expect(tree[0]!.columns).toHaveLength(2)
  })

  it('選多個區塊一起置中；只選一個容器時換種類；取消區塊', () => {
    const v = make('甲\n\n乙')
    wrapRange(v, 0, v.state.doc.length, 'center')
    expect(v.state.doc.toString()).toBe(':::center\n甲\n\n乙\n:::')
    wrapRange(v, 0, v.state.doc.length, 'block')
    expect(v.state.doc.toString()).toBe(':::block\n甲\n\n乙\n:::')
    setAlign(v, 0, null)
    expect(v.state.doc.toString()).toBe('甲\n\n乙')
  })

  it('只選一個區塊不能並排', () => {
    const v = make('甲\n\n乙')
    expect(rowFromRange(v, 0, 1)).toBe(false)
  })
})

describe('擺放工具列', () => {
  it('選取時出現，顯示區塊數量；按下並排', () => {
    const v = make('甲\n\n乙\n\n丙')
    expect(v.dom.querySelector('[data-testid="layout-toolbar"]')).toBeNull()
    v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } })
    const bar = v.dom.querySelector<HTMLElement>('[data-testid="layout-toolbar"]')!
    expect(bar.textContent).toContain('已選 3 個區塊')
    const rowBtn = bar.querySelector<HTMLButtonElement>('[data-testid="toolbar-row"]')!
    expect(rowBtn.title).toBe('並排成 3 欄')
    rowBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(v.state.doc.toString()).toBe(':::row\n甲\n|||\n乙\n|||\n丙\n:::')
  })

  it('只選一個區塊時並排按鈕停用', () => {
    const v = make('甲\n\n乙')
    v.dispatch({ selection: { anchor: 0, head: 1 } })
    const btn = v.dom.querySelector<HTMLButtonElement>('[data-testid="toolbar-row"]')!
    expect(btn.disabled).toBe(true)
    v.dom.querySelector<HTMLElement>('[data-testid="toolbar-center"]')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(v.state.doc.toString()).toBe(':::center\n甲\n:::\n\n乙')
  })
})
