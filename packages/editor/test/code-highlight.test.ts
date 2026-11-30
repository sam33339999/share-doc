import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { codeBlockHighlighting } from '../src/code-blocks'
import { codeLanguage, highlightHtml, whenHighlighterIdle } from '../src/code-highlight'
import { renderMarkdown } from '../src/render'

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})

describe('code highlight', () => {
  it('認得語言和別名，不認得的回傳 null', () => {
    expect(codeLanguage('ts')).toBe('ts')
    expect(codeLanguage('TypeScript')).toBe('typescript')
    expect(codeLanguage('py {1,3}')).toBe('py')
    expect(codeLanguage('rust')).toBe('rust')
    expect(codeLanguage('')).toBeNull()
    expect(codeLanguage('沒有這種語言')).toBeNull()
  })

  it('第一次先回傳空字串（顯示純文字），文法載完後上色，亮暗兩組顏色', async () => {
    const code = 'const a = 1 // 註解\n'
    expect(highlightHtml(code, 'javascript')).toBe('')
    await whenHighlighterIdle()
    const html = highlightHtml(code, 'javascript')
    expect(html).toContain('class="sd-tok"')
    expect(html).toContain('--shiki-light:')
    expect(html).toContain('--shiki-dark:')
    expect(html).toContain('註解')
  })

  it('預覽：```ts 上色，程式碼裡的 HTML 會被跳脫', async () => {
    const md = '```ts\nconst el = "<script>alert(1)</script>"\n```'
    renderMarkdown(md)
    await whenHighlighterIdle()
    const html = renderMarkdown(md)
    expect(html).toContain('class="sd-tok"')
    expect(html).toContain('language-ts')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('預覽：不認得的語言照原樣顯示', () => {
    const html = renderMarkdown('```whatever\n<b>x</b>\n```')
    expect(html).not.toContain('sd-tok')
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;')
  })

  it('編輯器：```python 區塊裡的程式碼上色，語言載完自動重畫', async () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    view = new EditorView({
      parent,
      state: EditorState.create({
        doc: '文字\n\n```python\ndef hello():\n    return "hi"\n```\n',
        extensions: [markdown({ base: markdownLanguage }), codeBlockHighlighting()],
      }),
    })
    ensureSyntaxTree(view.state, view.state.doc.length, 1000)
    await whenHighlighterIdle()
    await vi.waitFor(() => {
      const toks = [...view!.contentDOM.querySelectorAll<HTMLElement>('.sd-tok')]
      expect(toks.map((t) => t.textContent)).toContain('def')
      expect(toks[0]!.getAttribute('style')).toContain('--shiki-light:')
    })
    // 區塊外面的文字不上色
    expect(view.contentDOM.querySelector('.cm-line .sd-tok')?.closest('.cm-line')?.textContent).not.toBe('文字')
  })
})
