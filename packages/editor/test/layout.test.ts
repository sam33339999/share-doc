import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadDiagramEngine } from '../src/diagram'
import { parseLayoutTree, rowOpener, rowRatiosEdit, scanLayout, serialize } from '../src/layout'
import { blockAt, joinWithNext, rowInfo, setAlign, setRatios, splitRow } from '../src/layout-commands'
import { livePreview, setPreviewFocus } from '../src/live-preview'
import { mountRendered, renderMarkdown } from '../src/render'

// pele 是延遲載入的；這裡的測試要同步拿到 SVG，先載好。
beforeAll(() => loadDiagramEngine())

const MERMAID = '```mermaid\nflowchart LR\n  A --> B\n```'

describe('版面容器解析', () => {
  it('對齊與並排，含比例', () => {
    const tree = parseLayoutTree(`前言\n:::center\n${MERMAID}\n:::\n:::row 1 2\n左邊\n|||\n右邊\n:::\n結尾`)
    expect(tree.map((n) => n.type)).toEqual(['md', 'align', 'row', 'md'])
    expect(tree[1]).toMatchObject({ type: 'align', align: 'center' })
    expect(tree[2]).toMatchObject({ type: 'row', ratios: [1, 2] })
    if (tree[2]!.type === 'row') expect(tree[2]!.columns.map(serialize)).toEqual(['左邊', '右邊'])
  })

  it('巢狀：並排的某一欄裡置中', () => {
    const tree = parseLayoutTree(':::row\n:::center\n置中的內容\n:::\n|||\n右\n:::')
    expect(tree).toHaveLength(1)
    const row = tree[0]!
    if (row.type !== 'row') throw new Error()
    expect(row.columns[0]![0]).toMatchObject({ type: 'align', align: 'center' })
  })

  it('程式碼區塊裡的標記不算；沒有結尾的容器當成一般文字', () => {
    expect(scanLayout('```\n:::center\n:::\n```')).toEqual([])
    expect(parseLayoutTree('```md\n:::row\n|||\n:::\n```')).toMatchObject([{ type: 'md', text: '```md\n:::row\n|||\n:::\n```' }])
    const t = parseLayoutTree(':::center\n還沒打完')
    expect(t).toMatchObject([{ type: 'md', text: ':::center\n還沒打完' }])
    expect(t).toHaveLength(1)
  })

  it('scanLayout 回傳最上層容器的位置', () => {
    const src = `a\n:::row\nx\n|||\n:::center\ny\n:::\n:::\nb`
    const r = scanLayout(src)
    expect(r).toHaveLength(1)
    expect(src.slice(r[0]!.from, r[0]!.to)).toBe(':::row\nx\n|||\n:::center\ny\n:::\n:::')
  })
})

describe('Markdown 渲染（預覽模式）', () => {
  it('<br>、<br/>、<br /> 是換行（表格的格子裡也是）；程式碼裡照原文顯示', () => {
    const el = document.createElement('div')
    el.innerHTML = renderMarkdown('| a | b |\n| --- | --- |\n| 一<br>二<br/>三<BR />四 | `<br>` |\n\n段落<br>文字')
    const [first, second] = [...el.querySelectorAll('tbody td')]
    expect(first!.querySelectorAll('br')).toHaveLength(3)
    expect(first!.textContent).toBe('一\n二\n三\n四')
    expect(second!.querySelector('br')).toBeNull()
    expect(second!.textContent).toBe('<br>')
    expect(el.querySelector('p')!.querySelectorAll('br')).toHaveLength(1)
    expect(el.querySelector('p')!.textContent).toBe('段落\n文字')
  })

  it('對齊、並排、Mermaid、wikilink、待辦', () => {
    const html = renderMarkdown(`:::row 1 2\n${MERMAID}\n|||\n:::center\n看 [[規格|這裡]]\n:::\n:::\n\n- [x] 完成\n- [ ] 未完成`)
    const el = document.createElement('div')
    el.innerHTML = html
    const row = el.querySelector('.sd-row')!
    expect(row.querySelectorAll(':scope > .sd-col')).toHaveLength(2)
    expect((row.children[1] as HTMLElement).style.flex).toMatch(/^2 1 0/)
    expect(row.querySelector('.sd-mermaid svg')).not.toBeNull()
    expect(row.querySelector('.sd-align-center a.sd-wikilink')?.textContent).toBe('這裡')
    expect(el.querySelectorAll('input.sd-task')).toHaveLength(2)
    expect(el.querySelector<HTMLInputElement>('input.sd-task')!.checked).toBe(true)
  })

  it('使用者寫的 HTML 會被跳脫', () => {
    const html = renderMarkdown('<img src=x onerror=alert(1)> <script>alert(1)</script>')
    expect(html).not.toMatch(/<img|<script/)
  })

  it('掛上媒體元件、處理連結點擊', () => {
    const el = document.createElement('div')
    const mountMedia = vi.fn(() => () => {})
    const onOpenLink = vi.fn()
    const cleanup = mountRendered(el, renderMarkdown('![圖](blob:abc) [[目標]] [外部](https://example.com)'), { mountMedia, onOpenLink })
    expect(mountMedia).toHaveBeenCalledWith(expect.any(HTMLElement), 'blob:abc', '圖', null)
    el.querySelector<HTMLElement>('a.sd-wikilink')!.click()
    expect(onOpenLink).toHaveBeenCalledWith('目標', 'wikilink', expect.any(HTMLElement))
    el.querySelector<HTMLElement>('a.sd-link')!.click()
    expect(onOpenLink).toHaveBeenCalledWith('https://example.com', 'url', expect.any(HTMLElement))
    cleanup()
  })
})

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})

function make(doc: string, cursor = 0, focused = true) {
  const parent = document.createElement('div')
  parent.style.width = '800px'
  document.body.appendChild(parent)
  view = new EditorView({
    parent,
    state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [markdown({ base: markdownLanguage }), livePreview()] }),
  })
  ensureSyntaxTree(view.state, view.state.doc.length, 1000)
  view.dispatch({ selection: { anchor: cursor }, effects: setPreviewFocus.of(focused) })
  return view
}

describe('版面指令', () => {
  it('找到游標所在的區塊', () => {
    const v = make(`第一段\n第二行\n\n${MERMAID}\n\n最後`)
    expect(v.state.sliceDoc(blockAt(v.state, 2)!.from, blockAt(v.state, 2)!.to)).toBe('第一段\n第二行')
    const m = blockAt(v.state, v.state.doc.toString().indexOf('A -->'))!
    expect(v.state.sliceDoc(m.from, m.to)).toBe(MERMAID)
    expect(blockAt(v.state, v.state.doc.toString().indexOf('\n\n') + 1)).toBeNull()
  })

  it('置中、改成靠右、取消對齊', () => {
    const v = make(`${MERMAID}\n\n後面`)
    setAlign(v, 5, 'center')
    expect(v.state.doc.toString()).toBe(`:::center\n${MERMAID}\n:::\n\n後面`)
    setAlign(v, 15, 'right')
    expect(v.state.doc.toString()).toBe(`:::right\n${MERMAID}\n:::\n\n後面`)
    setAlign(v, 15, null)
    expect(v.state.doc.toString()).toBe(`${MERMAID}\n\n後面`)
  })

  it('並排、加第三欄、改比例、取消並排', () => {
    const v = make('甲\n\n乙\n\n丙')
    joinWithNext(v, 0)
    expect(v.state.doc.toString()).toBe(':::row\n甲\n|||\n乙\n:::\n\n丙')
    joinWithNext(v, 0)
    expect(v.state.doc.toString()).toBe(':::row\n甲\n|||\n乙\n|||\n丙\n:::')
    expect(rowInfo(v.state, 0)).toEqual({ columns: 3, ratios: [] })
    setRatios(v, 0, [1, 2, 1])
    expect(v.state.doc.toString().split('\n')[0]).toBe(':::row 1 2 1')
    splitRow(v, 0)
    expect(v.state.doc.toString()).toBe('甲\n\n乙\n\n丙')
  })
})

describe('混合模式的版面容器', () => {
  it('游標不在容器裡時整塊渲染；移進去顯示原始碼', () => {
    const doc = `開頭\n\n:::row\n${MERMAID}\n|||\n第二欄\n:::\n\n結尾`
    const v = make(doc, doc.length)
    const block = v.dom.querySelector('[data-testid="layout-block"]')!
    expect(block.querySelectorAll('.sd-col')).toHaveLength(2)
    expect(block.querySelector('.sd-mermaid svg')).not.toBeNull()
    // 容器裡的 Mermaid 不會另外再畫一次
    expect(v.dom.querySelectorAll('[data-testid="mermaid-preview"]')).toHaveLength(0)
    v.dispatch({ selection: { anchor: doc.indexOf('第二欄') } })
    expect(v.dom.querySelector('[data-testid="layout-block"]')).toBeNull()
    expect(v.contentDOM.textContent).toContain(':::row')
  })

  it('編輯器沒有焦點時也渲染', () => {
    const v = make(':::center\n置中\n:::', 3, false)
    expect(v.dom.querySelector('[data-testid="layout-block"] .sd-align-center')?.textContent).toContain('置中')
  })
})

describe('拖曳欄寬寫回 :::row', () => {
  it('rowOpener：約成最簡單的整數，全部一樣時不寫比例', () => {
    expect(rowOpener([50, 50])).toBe(':::row')
    expect(rowOpener([33.3, 66.7])).toBe(':::row 1 2')
    expect(rowOpener([30, 70])).toBe(':::row 3 7')
    expect(rowOpener([25, 25, 50])).toBe(':::row 1 1 2')
    expect(rowOpener([0.2, 99.8])).toBe(':::row 1 100')
  })

  it('rowRatiosEdit：只改那一行的 :::row', () => {
    const text = '前言\n:::row\n左\n|||\n右\n:::\n:::center\n置中\n:::'
    const e = rowRatiosEdit(text, 1, [25, 75])!
    expect(text.slice(0, e.from) + e.insert + text.slice(e.to)).toBe('前言\n:::row 1 3\n左\n|||\n右\n:::\n:::center\n置中\n:::')
    expect(rowRatiosEdit(text, 0, [1, 2])).toBeNull()
    expect(rowRatiosEdit(text, 6, [1, 2])).toBeNull()
    expect(rowRatiosEdit(text, 99, [1, 2])).toBeNull()
  })
})

describe('預覽裡的欄寬分隔線', () => {
  it('有 onResizeRow 才放分隔線；拖曳後回報那一行和比例', () => {
    const el = document.createElement('div')
    document.body.appendChild(el)
    const html = renderMarkdown('前言\n\n:::row\n左\n|||\n右\n:::')
    const off = mountRendered(el, html, {})
    expect(el.querySelectorAll('[data-testid="row-resizer"]')).toHaveLength(0)
    off()
    const calls: [number, number[]][] = []
    const off2 = mountRendered(el, html, { onResizeRow: (line, ratios) => calls.push([line, ratios]) })
    const handle = el.querySelector<HTMLElement>('[data-testid="row-resizer"]')!
    expect(handle).toBeTruthy()
    const cols = el.querySelectorAll<HTMLElement>('.sd-col')
    cols[0]!.getBoundingClientRect = () => ({ width: 200 }) as DOMRect
    cols[1]!.getBoundingClientRect = () => ({ width: 200 }) as DOMRect
    handle.setPointerCapture = () => {}
    handle.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: 100, pointerId: 1 }))
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 900, pointerId: 1 }))
    expect(cols[0]!.style.flexGrow).toBe('360') // 拖曳中直接改寬度，每欄至少 10%
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 200, pointerId: 1 }))
    handle.dispatchEvent(new PointerEvent('pointerup', { clientX: 200, pointerId: 1 }))
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe(2)
    expect(calls[0]![1].map(Math.round)).toEqual([75, 25])
    off2()
    el.remove()
  })
})
