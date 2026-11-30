import { beforeAll, describe, expect, it } from 'vitest'
import { loadDiagramEngine } from '../src/diagram'
import { renderMarkdown } from '../src/render'

// pele 是延遲載入的；這裡的測試要同步拿到 SVG，先載好。
beforeAll(() => loadDiagramEngine())

const lines = (html: string) => {
  const el = document.createElement('div')
  el.innerHTML = html
  return [...el.querySelectorAll<HTMLElement>('[data-line]')].map((e) => [e.tagName.toLowerCase() + (e.className ? `.${e.className.split(' ')[0]}` : ''), Number(e.dataset.line)])
}

describe('行號標記（分割模式的捲動同步）', () => {
  it('一般 Markdown 的每個區塊', () => {
    expect(lines(renderMarkdown('# 標題\n\n第一段\n第二行\n\n- 清單\n\n```mermaid\nflowchart LR\n  A --> B\n```'))).toEqual([
      ['h1', 0],
      ['p', 2],
      ['ul', 5],
      ['div.sd-mermaid', 7],
    ])
  })

  it('版面容器裡的內容是原文的絕對行號', () => {
    const src = '前言\n\n:::row\n左欄\n|||\n:::center\n## 右欄標題\n:::\n:::\n\n結尾'
    const got = lines(renderMarkdown(src))
    expect(got).toContainEqual(['div.sd-row', 2])
    expect(got).toContainEqual(['p', 3]) // 左欄
    expect(got).toContainEqual(['div.sd-align', 5])
    expect(got).toContainEqual(['h2', 6])
    expect(got.at(-1)).toEqual(['p', 10])
  })
})
