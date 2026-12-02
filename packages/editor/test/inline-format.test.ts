import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it } from 'vitest'
import { clearFormat, setTextColor, toggleMark } from '../src/inline-format'
import { pairInlineTags, scanInlineTags, TEXT_COLORS } from '../src/inline-html'
import { layoutToolbar, setToolbarFocus } from '../src/layout-toolbar'
import { livePreview, setPreviewFocus } from '../src/live-preview'
import { renderMarkdown } from '../src/render'
// 測試在瀏覽器裡跑，讀不了檔案：用 Vite 的 ?raw 拿 CSS 的原文
import previewCss from '../../ui-kit/src/styles/preview.css?raw'

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})

/** `[` `]` 標出選取範圍（或 `‸` 是游標）。 */
function make(marked: string, extra: Extension = []) {
  const cursor = marked.indexOf('‸')
  const from = cursor >= 0 ? cursor : marked.indexOf('[')
  const doc = marked.replace('‸', '').replace('[', '').replace(']', '')
  const to = cursor >= 0 ? cursor : marked.indexOf(']') - 1
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  view = new EditorView({
    parent,
    state: EditorState.create({ doc, selection: EditorSelection.range(from, to), extensions: [markdown({ base: markdownLanguage }), extra] }),
  })
  // 選取工具列只在編輯器有焦點時出現（測試環境不一定拿得到真正的焦點，直接送 effect）
  view.dispatch({ effects: setToolbarFocus.of(true) })
  return view
}

/** 文件內容，選取範圍用 `[` `]` 標出來。 */
function show(v: EditorView) {
  const { from, to } = v.state.selection.main
  const d = v.state.doc.toString()
  if (from === to) return d.slice(0, from) + '‸' + d.slice(from)
  return d.slice(0, from) + '[' + d.slice(from, to) + ']' + d.slice(to)
}

describe('切換格式', () => {
  it('包起來；選取範圍留在文字上，可以接著套別的格式', () => {
    const v = make('這是[重點]文字')
    toggleMark(v, 'bold')
    expect(show(v)).toBe('這是**[重點]**文字')
    toggleMark(v, 'italic')
    expect(show(v)).toBe('這是***[重點]***文字')
    toggleMark(v, 'underline')
    expect(show(v)).toBe('這是***<u>[重點]</u>***文字')
  })

  it('再按一次是拿掉（標記在選取範圍外面）；粗斜體各自拿掉', () => {
    const v = make('這是***[重點]***文字')
    toggleMark(v, 'bold')
    expect(show(v)).toBe('這是*[重點]*文字')
    toggleMark(v, 'italic')
    expect(show(v)).toBe('這是[重點]文字')
  })

  it('斜體不會把粗體的 ** 當成斜體', () => {
    const v = make('**[粗]**')
    toggleMark(v, 'italic')
    expect(show(v)).toBe('***[粗]***')
  })

  it('選取範圍連標記一起選：也是拿掉', () => {
    const v = make('[<mark>重點</mark>]')
    toggleMark(v, 'highlight')
    expect(v.state.doc.toString()).toBe('重點')
    v.destroy()
    const w = make('a [~~刪~~] b')
    toggleMark(w, 'strike')
    expect(w.state.doc.toString()).toBe('a 刪 b')
  })

  it('好幾行：每一行各自包，空行和頭尾空白略過；全部都有才拿掉', () => {
    const v = make('[第一行\n\n  第二行 ]')
    toggleMark(v, 'bold')
    expect(v.state.doc.toString()).toBe('**第一行**\n\n  **第二行** ')
    v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } })
    toggleMark(v, 'bold')
    expect(v.state.doc.toString()).toBe('第一行\n\n  第二行 ')
  })

  it('只有游標：插入一對標記，游標在中間', () => {
    const v = make('文字‸')
    toggleMark(v, 'code')
    expect(show(v)).toBe('文字`‸`')
  })

  it('行內程式碼不會把 ``` 當成反引號', () => {
    const v = make('```[a]```')
    toggleMark(v, 'code')
    expect(v.state.doc.toString()).toBe('````a````')
  })

  it('唯讀時不做事', () => {
    const v = make('[字]', [EditorState.readOnly.of(true)])
    expect(toggleMark(v, 'bold')).toBe(false)
    expect(v.state.doc.toString()).toBe('字')
  })
})

describe('文字顏色', () => {
  it('包起來、換顏色（不會一層包一層）、拿掉', () => {
    const v = make('這是[紅字]')
    setTextColor(v, '#d44c47')
    expect(show(v)).toBe('這是<span style="color: #d44c47">[紅字]</span>')
    setTextColor(v, '#337ea9')
    expect(show(v)).toBe('這是<span style="color: #337ea9">[紅字]</span>')
    setTextColor(v, null)
    expect(show(v)).toBe('這是[紅字]')
  })
})

describe('清除格式', () => {
  it('拿掉外面包著的格式和裡面成對的標記', () => {
    const v = make('<span style="color: #d44c47">**[重點 *斜* <u>底</u> `碼`]**</span> 後面 **不動**')
    clearFormat(v)
    expect(v.state.doc.toString()).toBe('重點 斜 底 碼 後面 **不動**')
  })
})

describe('行內標籤的解析', () => {
  it('只認得 <u>、<mark>、<span style="color">，顏色只接受 #hex 和英文名稱', () => {
    const names = (s: string) => scanInlineTags(s).map((t) => `${t.open ? '' : '/'}${t.name}${t.color ? `:${t.color}` : ''}`)
    expect(names('<u>a</u><mark>b</mark><span style="color: red">c</span>')).toEqual(['u', '/u', 'mark', '/mark', 'span:red', '/span'])
    expect(names('<b>x</b><span style="color: red; background: url(x)">y</span><span style="color: #12345g">z</span>')).toEqual(['/span', '/span'])
    expect(names('<span style="color:expression(alert(1))">x</span>')).toEqual(['/span'])
  })

  it('配對：沒有配對的、交錯的不算', () => {
    const pairs = (s: string) => pairInlineTags(scanInlineTags(s)).map((p) => s.slice(p.open.to, p.close.from))
    expect(pairs('<u>a</u> <u>b')).toEqual(['a'])
    expect(pairs('<u><mark>a</u></mark>')).toEqual(['<mark>a'])
    expect(pairs('<mark><u>a</u></mark>')).toEqual(['<u>a</u>', 'a'])
  })
})

describe('預覽的渲染', () => {
  const html = (md: string) => renderMarkdown(md).trim()
  it('成對的標籤重新產生乾淨的 HTML；其他 HTML 照樣跳脫', () => {
    expect(html('<u>底</u> <mark>亮</mark> <span style="color: #337ea9">藍</span>')).toContain(
      '<u>底</u> <mark>亮</mark> <span class="sd-color" data-color="blue" style="color: #337ea9">藍</span>',
    )
    expect(html('<u onclick="x">a</u><script>alert(1)</script>')).not.toMatch(/<script|<u onclick/)
    expect(html('<span style="color: red">紅</span>')).toContain('<span class="sd-color" data-color="red" style="color: red">紅</span>')
  })

  it('沒配對的標籤、跨行的標籤、程式碼裡的標籤照原文顯示', () => {
    expect(html('<u>沒有結尾')).toContain('&lt;u&gt;沒有結尾')
    expect(html('<u>第一行\n第二行</u>')).toContain('&lt;u&gt;第一行')
    expect(html('`<u>碼</u>`')).toContain('<code>&lt;u&gt;碼&lt;/u&gt;</code>')
  })

  it('跟粗體、連結一起用', () => {
    const el = document.createElement('div')
    el.innerHTML = renderMarkdown('**<u>粗底</u>** [<mark>連結</mark>](https://x.y)')
    expect(el.querySelector('strong > u')?.textContent).toBe('粗底')
    expect(el.querySelector('a > mark')?.textContent).toBe('連結')
  })
})

describe('混合模式', () => {
  function hybrid(doc: string, focused = false, cursor = 0) {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    view = new EditorView({
      parent,
      state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [markdown({ base: markdownLanguage }), livePreview()] }),
    })
    ensureSyntaxTree(view.state, view.state.doc.length, 1000)
    view.dispatch({ effects: setPreviewFocus.of(focused) })
    return view.contentDOM
  }

  it('游標不在那一行：藏起標籤；在那一行：看得到標籤，格式照樣套用', () => {
    expect(hybrid('<u>底線</u>\n\n下一行').querySelector('.cm-line')!.textContent).toBe('底線')
    const dom = hybrid('<u>底線</u>\n\n下一行', true, 1)
    expect(dom.querySelector('.cm-line')!.textContent).toBe('<u>底線</u>')
    expect(dom.querySelector('.cm-sd-u')?.textContent).toBe('底線')
  })

  it('程式碼裡的標籤不處理', () => {
    const dom = hybrid('`<u>碼</u>`')
    expect(dom.querySelector('.cm-sd-u')).toBeNull()
  })
})

describe('選取後的工具列', () => {
  const labels = {
    selected: (n: number) => `已選 ${n} 個區塊`, block: '區塊', left: '左', center: '中', right: '右', row: (n: number) => `並排 ${n}`, rowNeedsTwo: '至少 2 個',
    format: {
      marks: { bold: '粗', italic: '斜', underline: '底', strike: '刪', code: '碼', highlight: '亮' },
      color: '顏色', colors: Object.fromEntries(TEXT_COLORS.map((c) => [c.name, c.name])) as Record<(typeof TEXT_COLORS)[number]['name'], string>,
      defaultColor: '預設', clear: '清除',
    },
  }
  const toolbar = () => document.querySelector<HTMLElement>('[data-testid="layout-toolbar"]')
  const press = (testid: string) => toolbar()!.querySelector<HTMLElement>(`[data-testid="${testid}"]`)!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))

  it('按鈕套用格式和顏色；唯讀的編輯器沒有工具列', async () => {
    const v = make('這是[重點]', [layoutToolbar(labels)])
    await new Promise((r) => requestAnimationFrame(r))
    expect(toolbar()?.textContent).toContain('已選 1 個區塊')
    press('format-bold')
    expect(v.state.doc.toString()).toBe('這是**重點**')
    await new Promise((r) => requestAnimationFrame(r))
    expect(toolbar()!.querySelector<HTMLElement>('[data-testid="format-palette"]')!.hidden).toBe(true)
    press('format-color')
    expect(toolbar()!.querySelector<HTMLElement>('[data-testid="format-palette"]')!.hidden).toBe(false)
    press('format-color-green')
    expect(v.state.doc.toString()).toBe('這是**<span style="color: #448361">重點</span>**')
    v.destroy()
    view = make('[唯讀]', [layoutToolbar(labels), EditorState.readOnly.of(true)])
    await new Promise((r) => requestAnimationFrame(r))
    expect(toolbar()).toBeNull()
  })
})

it('深色主題的顏色：preview.css 跟 TEXT_COLORS 一致', () => {
  const css = previewCss
  for (const c of TEXT_COLORS) expect(css).toContain(`.dark [data-color="${c.name}"] { color: ${c.dark} !important; }`)
})
