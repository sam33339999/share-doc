import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { findImageInSource, formatImageAlt, imageResizeEdit, parseImageAlt, resizeImageEdit } from '../src/image-size'
import { mountRendered, normalizeImageUrl, renderMarkdown } from '../src/render'
// 測試在瀏覽器裡跑，讀不了檔案：用 Vite 的 ?raw 拿 CSS 的原文（哪一邊的把手要藏起來寫在 CSS 裡）
import previewCss from '../../ui-kit/src/styles/preview.css?raw'

const apply = (text: string, e: { from: number; to: number; insert: string } | null) => (e ? text.slice(0, e.from) + e.insert + text.slice(e.to) : text)

describe('圖片大小的語法 ![說明|寬](網址)', () => {
  it('解析和寫回', () => {
    expect(parseImageAlt('貓|300')).toEqual({ alt: '貓', size: { width: 300, height: null } })
    expect(parseImageAlt('貓 | 300x200')).toEqual({ alt: '貓', size: { width: 300, height: 200 } })
    expect(parseImageAlt('|120')).toEqual({ alt: '', size: { width: 120, height: null } })
    expect(parseImageAlt('a|b|64')).toEqual({ alt: 'a|b', size: { width: 64, height: null } })
    expect(parseImageAlt('表格裡\\|80')).toEqual({ alt: '表格裡', size: { width: 80, height: null } })
    for (const plain of ['貓', '貓|', '貓|abc', '貓|0', '貓|300px', '2024|']) expect(parseImageAlt(plain).size).toBeNull()
    expect(formatImageAlt('貓', { width: 300.4, height: null })).toBe('貓|300')
    expect(formatImageAlt('貓', { width: 300, height: 200 })).toBe('貓|300x200')
    expect(formatImageAlt('貓', null)).toBe('貓')
    expect(formatImageAlt('貓', { width: 50, height: null }, true)).toBe('貓\\|50')
  })

  it('拖曳之後改寫寬度（高度拿掉，照比例）', () => {
    const t = '前面 ![貓|300x200](blob:a "標題") 後面'
    expect(apply(t, resizeImageEdit(t, 3, 180))).toBe('前面 ![貓|180](blob:a "標題") 後面')
    const plain = '![](blob:a)'
    expect(apply(plain, resizeImageEdit(plain, 0, 99))).toBe('![|99](blob:a)')
    expect(apply(plain, resizeImageEdit(plain, 0, 5))).toBe('![|32](blob:a)') // 最小 32px
    expect(resizeImageEdit('![|99](blob:a)', 0, 99)).toBeNull() // 沒變
    expect(resizeImageEdit('不是圖片', 0, 99)).toBeNull()
    const table = '| a | ![圖\\|50](blob:a) |'
    expect(apply(table, resizeImageEdit(table, 6, 70))).toBe('| a | ![圖\\|70](blob:a) |')
  })

  it('預覽：從段落的行號、網址、第幾張找回原文', () => {
    const t = '# 標題\n\n`![假的](blob:a)` ![一](blob:a) ![二](blob:b)\n\n![三](blob:a)'
    // 第 2 行（從 0 起算）的 blob:a：程式碼裡的那張網址一樣，第 0 張會先找到它 —— 用第 1 張
    expect(findImageInSource(t, 2, 'blob:b', 0, normalizeImageUrl)).toBe(t.indexOf('![二]'))
    expect(findImageInSource(t, 4, 'blob:a', 0, normalizeImageUrl)).toBe(t.indexOf('![三]'))
    expect(findImageInSource(t, 9, 'blob:a', 0, normalizeImageUrl)).toBeNull()
    expect(apply(t, imageResizeEdit(t, 4, 'blob:a', 0, 64, normalizeImageUrl))).toBe(t.replace('![三]', '![三|64]'))
  })

  it('預覽的 HTML：大小、行號、同一行第幾張', () => {
    const el = document.createElement('div')
    el.innerHTML = renderMarkdown('文字\n\n![a|100](blob:x) ![b](blob:x)\n\n:::center\n![c|50x40](blob:y)\n:::')
    const m = [...el.querySelectorAll<HTMLElement>('.sd-media')]
    expect(m.map((x) => [x.dataset.alt, x.dataset.width, x.dataset.height, x.dataset.line, x.dataset.nth])).toEqual([
      ['a', '100', undefined, '2', '0'],
      ['b', undefined, undefined, '2', '1'],
      ['c', '50', '40', '5', '0'],
    ])
  })

  it('預覽：有 onResizeImage 才有把手，拖曳後回報新的寬度', () => {
    const el = document.createElement('div')
    document.body.appendChild(el)
    const onResizeImage = vi.fn()
    const md = '段落\n\n![圖|100](data:image/png;base64,iVBORw0KGgo=)'
    let cleanup = mountRendered(el, renderMarkdown(md), {})
    expect(el.querySelector('.sd-resize-handle')).toBeNull()
    expect(el.querySelector<HTMLImageElement>('img')!.style.width).toBe('100px')
    cleanup()
    cleanup = mountRendered(el, renderMarkdown(md), { onResizeImage })
    const handle = el.querySelector<HTMLElement>('.sd-resize-handle')!
    const img = el.querySelector<HTMLImageElement>('img')!
    img.getBoundingClientRect = () => ({ width: 100 }) as DOMRect
    handle.dispatchEvent(new PointerEvent('pointerdown', { clientX: 0, button: 0, bubbles: true }))
    handle.dispatchEvent(new PointerEvent('pointermove', { clientX: 60, bubbles: true }))
    expect(img.style.width).toBe('160px')
    handle.dispatchEvent(new PointerEvent('pointerup', { clientX: 60, bubbles: true }))
    expect(onResizeImage).toHaveBeenCalledWith(2, 'data:image/png;base64,iVBORw0KGgo=', 0, 160)
    cleanup()
    el.remove()
  })
})

describe('大小選單（小、中、大、原尺寸）', () => {
  const labels = { hint: '拖曳調整寬度', small: '小', medium: '中', large: '大', original: '原尺寸' }
  const PNG = 'data:image/png;base64,iVBORw0KGgo='

  it('原尺寸：拿掉說明文字裡的大小', () => {
    expect(apply('![貓|300](blob:a)', resizeImageEdit('![貓|300](blob:a)', 0, null))).toBe('![貓](blob:a)')
    expect(apply('![貓|300x200](blob:a)', resizeImageEdit('![貓|300x200](blob:a)', 0, null))).toBe('![貓](blob:a)')
    expect(resizeImageEdit('![貓](blob:a)', 0, null)).toBeNull()
    const table = '| a | ![圖\\|70](blob:a) |'
    expect(apply(table, resizeImageEdit(table, 6, null))).toBe('| a | ![圖](blob:a) |')
  })

  it('預覽：有文字才有選單，標出現在的大小，選了回報新的寬度（原尺寸是 null）', () => {
    const el = document.createElement('div')
    document.body.appendChild(el)
    const onResizeImage = vi.fn()
    let cleanup = mountRendered(el, renderMarkdown(`![圖|480](${PNG})`), { onResizeImage })
    expect(el.querySelector('[data-testid="image-sizes"]')).toBeNull()
    expect(el.querySelector('.sd-resize-handle')).not.toBeNull()
    cleanup()

    cleanup = mountRendered(el, renderMarkdown(`![圖|480](${PNG})`), { onResizeImage, imageResizeLabels: labels })
    const btn = (p: string) => el.querySelector<HTMLButtonElement>(`[data-testid="image-size-${p}"]`)!
    expect([...el.querySelectorAll('[data-testid="image-sizes"] button')].map((b) => b.textContent)).toEqual(['小', '中', '大', '原尺寸'])
    expect(btn('medium').getAttribute('aria-pressed')).toBe('true')
    expect(btn('small').getAttribute('aria-pressed')).toBe('false')
    expect(el.querySelector('.sd-resize-handle')!.getAttribute('title')).toBe('拖曳調整寬度')
    btn('medium').click() // 已經是中，不用改
    expect(onResizeImage).not.toHaveBeenCalled()
    btn('small').click()
    expect(onResizeImage).toHaveBeenLastCalledWith(0, PNG, 0, 240)
    expect(el.querySelector('img')!.style.width).toBe('240px')
    btn('original').click()
    expect(onResizeImage).toHaveBeenLastCalledWith(0, PNG, 0, null)
    cleanup()

    // 沒寫大小：原尺寸是現在的
    cleanup = mountRendered(el, renderMarkdown(`![圖](${PNG})`), { onResizeImage, imageResizeLabels: labels })
    expect(btn('original').getAttribute('aria-pressed')).toBe('true')
    cleanup()
    el.remove()
  })
})

describe('把手跟著對齊方式', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgo='
  let style: HTMLStyleElement
  beforeAll(() => {
    style = document.createElement('style')
    style.textContent = previewCss
    document.head.appendChild(style)
  })
  afterAll(() => style.remove())
  const setup = (md: string) => {
    const el = document.createElement('div')
    document.body.appendChild(el)
    const onResizeImage = vi.fn()
    const cleanup = mountRendered(el, renderMarkdown(md), { onResizeImage })
    const wrap = el.querySelector<HTMLElement>('.sd-image-resizable')!
    const img = el.querySelector<HTMLImageElement>('img')!
    img.getBoundingClientRect = () => ({ width: 100 }) as DOMRect
    const drag = (testid: string, dx: number) => {
      const h = wrap.querySelector<HTMLElement>(`[data-testid="${testid}"]`)!
      h.dispatchEvent(new PointerEvent('pointerdown', { clientX: 500, button: 0, bubbles: true }))
      h.dispatchEvent(new PointerEvent('pointermove', { clientX: 500 + dx, bubbles: true }))
      h.dispatchEvent(new PointerEvent('pointerup', { clientX: 500 + dx, bubbles: true }))
    }
    const shown = () => [...wrap.querySelectorAll<HTMLElement>('.sd-resize-handle')].filter((h) => getComputedStyle(h).display !== 'none').map((h) => h.dataset.testid)
    return { el, wrap, onResizeImage, drag, shown, done: () => (cleanup(), el.remove()) }
  }

  it('靠左（沒有容器）：只有右邊的把手', () => {
    const t = setup(`![圖|100](${PNG})`)
    expect(t.wrap.dataset.resizeAlign).toBe('left')
    expect(t.shown()).toEqual(['image-resize'])
    t.done()
  })

  it('置中：兩邊都有，拖一邊寬度變兩倍（兩邊一起變，把手跟著滑鼠）', () => {
    const t = setup(`:::center\n![圖|100](${PNG})\n:::`)
    expect(t.wrap.dataset.resizeAlign).toBe('center')
    expect(t.shown()).toEqual(['image-resize', 'image-resize-left'])
    t.drag('image-resize-left', -30)
    expect(t.onResizeImage).toHaveBeenLastCalledWith(1, PNG, 0, 160)
    t.drag('image-resize', 20)
    expect(t.onResizeImage).toHaveBeenLastCalledWith(1, PNG, 0, 140)
    t.done()
  })

  it('靠右：只有左邊的把手，往左拉變寬', () => {
    const t = setup(`:::right\n![圖|100](${PNG})\n:::`)
    expect(t.wrap.dataset.resizeAlign).toBe('right')
    expect(t.shown()).toEqual(['image-resize-left'])
    t.drag('image-resize-left', -30)
    expect(t.onResizeImage).toHaveBeenLastCalledWith(1, PNG, 0, 130)
    t.done()
  })
})

it('表格裡的圖片：預覽也有把手，回報那一列的行號（以前表格的儲存格沒有行號）', () => {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const onResizeImage = vi.fn()
  const md = '| a | b |\n| --- | --- |\n| ![圖\\|100](data:image/png;base64,iVBORw0KGgo=) | x |'
  const cleanup = mountRendered(el, renderMarkdown(md), { onResizeImage })
  const handle = el.querySelector<HTMLElement>('td .sd-resize-handle')!
  el.querySelector<HTMLImageElement>('img')!.getBoundingClientRect = () => ({ width: 100 }) as DOMRect
  handle.dispatchEvent(new PointerEvent('pointerdown', { clientX: 0, button: 0, bubbles: true }))
  // 往內縮（儲存格很窄，往外拉會被限制在儲存格的寬度）
  handle.dispatchEvent(new PointerEvent('pointermove', { clientX: -20, bubbles: true }))
  handle.dispatchEvent(new PointerEvent('pointerup', { clientX: -20, bubbles: true }))
  expect(onResizeImage).toHaveBeenCalledWith(2, 'data:image/png;base64,iVBORw0KGgo=', 0, 80)
  expect(apply(md, imageResizeEdit(md, 2, 'data:image/png;base64,iVBORw0KGgo=', 0, 80, normalizeImageUrl))).toBe(md.replace('|100', '|80'))
  cleanup()
  el.remove()
})
