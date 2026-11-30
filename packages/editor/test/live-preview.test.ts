import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadDiagramEngine } from '../src/diagram'
import { livePreview, setPreviewFocus, type LivePreviewOptions } from '../src/live-preview'
import { editorTheme } from '../src/theme'

// pele 是延遲載入的；這裡的測試要同步拿到 SVG，先載好。
beforeAll(() => loadDiagramEngine())

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})

function make(doc: string, opts: LivePreviewOptions = {}, cursor = doc.length) {
  const parent = document.createElement('div')
  parent.style.width = '800px'
  document.body.appendChild(parent)
  view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      selection: { anchor: cursor },
      extensions: [markdown({ base: markdownLanguage }), livePreview(opts), editorTheme],
    }),
  })
  ensureSyntaxTree(view.state, view.state.doc.length, 1000)
  // 測試環境的 iframe 不一定拿得到真正的焦點，直接送 effect 模擬「編輯器有焦點」。
  view.dispatch({ selection: { anchor: cursor }, effects: setPreviewFocus.of(true) })
  return view
}

const lineText = (v: EditorView, i: number) => v.contentDOM.querySelectorAll('.cm-line')[i]?.textContent

describe('live preview', () => {
  it('游標不在的標題行隱藏 #，游標所在行顯示原始碼', () => {
    const v = make('# 標題一\n\n第二行', {}, 0)
    expect(lineText(v, 0)).toBe('# 標題一')
    v.dispatch({ selection: { anchor: v.state.doc.length } })
    expect(lineText(v, 0)).toBe('標題一')
    expect(v.contentDOM.querySelector('.cm-sd-h1')).not.toBeNull()
  })

  it('沒有焦點時，游標所在的行也顯示渲染後的樣子', () => {
    const v = make('# 標題\n\n內文', {}, 0)
    expect(lineText(v, 0)).toBe('# 標題')
    v.dispatch({ effects: setPreviewFocus.of(false) })
    expect(lineText(v, 0)).toBe('標題')
  })

  it('粗體、斜體、行內程式碼', () => {
    const v = make('**粗** *斜* `code`\n\n', {})
    expect(lineText(v, 0)).toBe('粗 斜 code')
    expect(v.contentDOM.querySelector('.cm-sd-strong')?.textContent).toBe('粗')
    expect(v.contentDOM.querySelector('.cm-sd-code')?.textContent).toBe('code')
  })

  it('連結：顯示文字，點擊時打開', () => {
    const onOpenLink = vi.fn()
    const v = make('看 [官網](https://example.com) 這裡\n\n', { onOpenLink })
    expect(lineText(v, 0)).toBe('看 官網 這裡')
    const link = v.contentDOM.querySelector<HTMLElement>('.cm-sd-link')!
    link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(onOpenLink).toHaveBeenCalledWith('https://example.com', 'url', expect.any(HTMLElement))
  })

  it('[[wikilink]] 和別名', () => {
    const onOpenLink = vi.fn()
    const v = make('參考 [[會議記錄]] 和 [[專案計畫|計畫]]\n\n', { onOpenLink })
    expect(lineText(v, 0)).toBe('參考 會議記錄 和 計畫')
    const links = v.contentDOM.querySelectorAll<HTMLElement>('.cm-sd-wikilink')
    expect([...links].map((l) => l.dataset.wikilink)).toEqual(['會議記錄', '專案計畫'])
    links[1]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(onOpenLink).toHaveBeenCalledWith('專案計畫', 'wikilink', expect.any(HTMLElement))
  })

  it('程式碼裡的 [[...]] 不算連結', () => {
    const v = make('`[[不是連結]]`\n\n', {})
    expect(v.contentDOM.querySelector('.cm-sd-wikilink')).toBeNull()
  })

  it('待辦清單的 checkbox 可以切換', () => {
    const v = make('- [ ] 買牛奶\n\n', {})
    const box = v.contentDOM.querySelector<HTMLInputElement>('.cm-sd-checkbox')!
    expect(box.checked).toBe(false)
    box.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    expect(v.state.doc.toString()).toBe('- [x] 買牛奶\n\n')
  })

  it('Mermaid 區塊：游標不在時顯示圖，移進去時顯示原始碼', () => {
    const doc = '前言\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n後記'
    const v = make(doc, {}, 0)
    const preview = v.dom.querySelector('[data-testid="mermaid-preview"]')
    expect(preview?.querySelector('svg')).not.toBeNull()
    v.dispatch({ selection: { anchor: doc.indexOf('A -->') } })
    expect(v.dom.querySelector('[data-testid="mermaid-preview"]')).toBeNull()
  })

  it('Mermaid 語法錯誤顯示錯誤訊息，不會讓預覽壞掉', () => {
    const v = make('```mermaid\nflowchart LR\n  A -->\n```\n\n文字', {}, 0)
    v.dispatch({ selection: { anchor: v.state.doc.length } })
    expect(v.dom.querySelector('.cm-sd-mermaid-error')?.textContent).toMatch(/line 2|Parse error/i)
    expect(lineText(v, v.contentDOM.querySelectorAll('.cm-line').length - 1)).toBe('文字')
  })

  it('圖片透過 resolveImage 載入', async () => {
    const resolveImage = vi.fn(async () => 'data:image/gif;base64,R0lGODlhAQABAAAAACw=')
    const v = make('![截圖](blob:abc)\n\n', { resolveImage })
    await vi.waitFor(() => expect(v.dom.querySelector<HTMLImageElement>('.cm-sd-image img')?.src).toMatch(/^data:/))
    expect(resolveImage).toHaveBeenCalledWith('blob:abc')
  })

  it('貼上圖片會呼叫 uploadFile 並插入 Markdown', async () => {
    const uploadFile = vi.fn(async (f: File) => `![${f.name}](blob:123)`)
    const v = make('', { uploadFile })
    const dt = new DataTransfer()
    dt.items.add(new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' }))
    v.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    await vi.waitFor(() => expect(v.state.doc.toString()).toBe('![shot.png](blob:123)'))
  })
})
