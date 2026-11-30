// pele 延遲載入：還沒載好時先畫佔位，載完自動重畫成 SVG。
// 每個測試檔在各自的 iframe 裡跑，這裡的 pele 一開始一定還沒載入。
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import { loadDiagramEngine } from '../src/diagram'
import { livePreview } from '../src/live-preview'
import { renderMarkdown } from '../src/render'

const MERMAID = '```mermaid\nflowchart LR\n  A --> B\n```'

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20))
  return cond()
}

describe('pele 延遲載入', () => {
  it('預覽 HTML 和編輯器：先畫佔位，載完自動換成 SVG', async () => {
    // 預覽（HTML 字串）：還沒載入時是佔位框，不是錯誤
    const before = renderMarkdown(MERMAID)
    expect(before).toContain('sd-mermaid-loading')
    expect(before).not.toContain('sd-mermaid-error')

    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc: `${MERMAID}\n\n文字`, selection: { anchor: MERMAID.length + 3 }, extensions: [markdown({ base: markdownLanguage }), livePreview()] }),
    })
    const box = () => view.dom.querySelector('[data-testid="mermaid-preview"]')
    // 第一次渲染時 pele 還沒到（render 會順便開始載入）
    expect(box()?.classList.contains('cm-sd-mermaid-loading')).toBe(true)

    await loadDiagramEngine()
    expect(await until(() => !!box()?.querySelector('svg'))).toBe(true)
    expect(box()?.classList.contains('cm-sd-mermaid-loading')).toBe(false)
    expect(renderMarkdown(MERMAID)).toContain('<svg')
    view.destroy()
  })
})
