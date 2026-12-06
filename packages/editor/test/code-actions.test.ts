import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { attachCodeActions, codeBlockOf, fenceCode, type CodeBlock } from '../src/code-actions'
import { loadDiagramEngine } from '../src/diagram'
import { createPreviewMount, renderMarkdown } from '../src/render'

// pele 是延遲載入的；這裡的測試要同步拿到 SVG，先載好。
beforeAll(() => loadDiagramEngine())

const hosts: HTMLElement[] = []
afterEach(() => hosts.splice(0).forEach((h) => h.remove()))

const A = '```mermaid\nflowchart LR\n  A --> B\n```'
const B = '```mermaid\nflowchart TD\n  X --> Y\n```'

function mount(text: string) {
  const el = document.createElement('div')
  el.className = 'sd-preview'
  document.body.appendChild(el)
  hosts.push(el)
  const m = createPreviewMount(el, {})
  m.update(renderMarkdown(text))
  return { el, m }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

describe('fenceCode', () => {
  it('包成 ``` 區塊；內容裡有 ``` 就用更長的圍欄', () => {
    expect(fenceCode('a', 'ts')).toBe('```ts\na\n```')
    expect(fenceCode('x\n```\ny')).toBe('````\nx\n```\ny\n````')
  })
})

describe('attachCodeActions', () => {
  it('每個 Mermaid 圖表、程式碼區塊各有一排按鈕，拿到的是那一塊的原始碼', () => {
    const { el } = mount(`第一版\n\n${A}\n\n第二版\n\n${B}\n\n\`\`\`ts\nconst a = 1\n\`\`\`\n\n- 清單裡的\n\n  ${B.replace(/\n/g, '\n  ')}`)
    const got: CodeBlock[] = []
    attachCodeActions(el, [{ id: 'copy', label: '複製', run: (b) => void got.push(b) }])
    const buttons = [...el.querySelectorAll<HTMLButtonElement>('[data-testid="code-action-copy"]')]
    expect(buttons).toHaveLength(4)
    buttons.forEach((b) => b.click())
    expect(got.map((b) => b.lang)).toEqual(['mermaid', 'mermaid', 'ts', 'mermaid'])
    expect(got[0]!.fenced).toBe(A)
    expect(got[1]!.fenced).toBe(B)
    expect(got[1]!.code).toBe('flowchart TD\n  X --> Y')
    expect(got[2]).toEqual({ lang: 'ts', code: 'const a = 1', fenced: '```ts\nconst a = 1\n```' })
    expect(got[3]!.fenced).toBe(B)
    // 圖表還是畫出來的
    expect(el.querySelectorAll('.sd-mermaid svg')).toHaveLength(3)
  })

  it('語法錯誤的圖表也拿得到原始碼；錯誤訊息的 <pre> 不算程式碼區塊', () => {
    const { el } = mount('```mermaid\nflowchart LR\n  A -->\n```')
    attachCodeActions(el, [{ id: 'copy', label: '複製', run: () => {} }])
    expect(el.querySelectorAll('.sd-code-actions')).toHaveLength(1)
    expect(codeBlockOf(el.querySelector<HTMLElement>('.sd-mermaid')!)?.code).toBe('flowchart LR\n  A -->')
    expect(codeBlockOf(el.querySelector<HTMLElement>('.sd-mermaid pre')!)).toBeNull()
  })

  it('區塊換掉後（串流、內容改了）補上按鈕；沒變的區塊按鈕留著、預覽照樣沿用', async () => {
    const { el, m } = mount(`${A}\n\n文字`)
    attachCodeActions(el, [{ id: 'copy', label: '複製', run: () => {} }])
    const first = el.querySelector('.sd-mermaid')!
    const bar = first.querySelector('.sd-code-actions')!
    m.update(renderMarkdown(`${A}\n\n文字改了\n\n${B}`))
    await settle()
    expect(el.querySelector('.sd-mermaid')).toBe(first)
    expect(first.querySelector('.sd-code-actions')).toBe(bar)
    expect(el.querySelectorAll('.sd-code-actions')).toHaveLength(2)
  })

  it('run 回傳字串時暫時換掉按鈕的字；清除後按鈕拿掉', async () => {
    vi.useFakeTimers()
    try {
      const { el } = mount(A)
      const off = attachCodeActions(el, [{ id: 'copy', label: '複製', run: async () => '已複製' }])
      const b = el.querySelector<HTMLButtonElement>('[data-testid="code-action-copy"]')!
      b.click()
      await vi.advanceTimersByTimeAsync(0)
      expect(b.textContent).toBe('已複製')
      await vi.advanceTimersByTimeAsync(2000)
      expect(b.textContent).toBe('複製')
      off()
      expect(el.querySelector('.sd-code-actions')).toBeNull()
      expect(el.querySelector('.sd-has-code-actions')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
