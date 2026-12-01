import { describe, expect, it, vi } from 'vitest'
import { findImageInSource, formatImageAlt, imageResizeEdit, parseImageAlt, resizeImageEdit } from '../src/image-size'
import { mountRendered, normalizeImageUrl, renderMarkdown } from '../src/render'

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
