import { describe, expect, it } from 'vitest'
import { createPreviewMount, renderMarkdown } from '../src/render'

// 分割模式打字時預覽只更新有變的區塊：沒變的區塊、已經載好的圖片不重畫（以前整片 innerHTML 重設，預覽一直閃）
function setup() {
  const el = document.createElement('div')
  const mounted: string[] = []
  const released: string[] = []
  const m = createPreviewMount(el, {
    mountMedia: (box, url) => {
      mounted.push(url)
      box.textContent = `[${url}]`
      return () => released.push(url)
    },
  })
  const show = (src: string) => m.update(renderMarkdown(src))
  return { el, m, show, mounted, released }
}

const byText = (el: HTMLElement, text: string) => [...el.children].find((c) => c.textContent?.includes(text)) as HTMLElement

describe('預覽只更新有變的區塊', () => {
  it('改一段文字，其他區塊的 DOM 留著', () => {
    const { el, show } = setup()
    show('# 標題\n\n第一段\n\n第二段')
    const h1 = el.querySelector('h1')!
    const second = byText(el, '第二段')
    show('# 標題\n\n第一段改了\n\n第二段')
    expect(el.querySelector('h1')).toBe(h1)
    expect(byText(el, '第二段')).toBe(second)
    expect(byText(el, '第一段改了')).toBeTruthy()
    expect(el.innerHTML).toBe(renderMarkdown('# 標題\n\n第一段改了\n\n第二段'))
  })

  it('前面多了幾行：沿用的區塊行號跟著更新', () => {
    const { el, show } = setup()
    show('第一段\n\n:::row\n左\n|||\n右\n:::')
    const row = el.querySelector<HTMLElement>('.sd-row')!
    expect(row.dataset.line).toBe('2')
    show('新的一段\n\n第一段\n\n:::row\n左\n|||\n右\n:::')
    expect(el.querySelector('.sd-row')).toBe(row)
    expect(row.dataset.line).toBe('4')
    expect(row.querySelector<HTMLElement>('p')!.dataset.line).toBe('5')
  })

  it('圖片沒變就不重新掛載，所在的段落改了也一樣', () => {
    const { el, show, mounted, released } = setup()
    show('前言\n\n文字 ![圖](https://a.test/x.png)\n\n![另一張](https://a.test/y.png)')
    expect(mounted).toEqual(['https://a.test/x.png', 'https://a.test/y.png'])
    const x = el.querySelector<HTMLElement>('.sd-media[data-src="https://a.test/x.png"]')!
    show('新的一行\n\n前言\n\n文字改了 ![圖](https://a.test/x.png)\n\n![另一張](https://a.test/y.png)')
    expect(mounted).toHaveLength(2)
    expect(released).toEqual([])
    expect(el.querySelector('.sd-media[data-src="https://a.test/x.png"]')).toBe(x)
    expect(x.dataset.line).toBe('4')
    expect(x.closest('p')!.textContent).toContain('文字改了')
  })

  it('圖片拿掉或改了大小才重新掛載', () => {
    const { show, mounted, released } = setup()
    show('![圖](https://a.test/x.png)\n\n![另一張](https://a.test/y.png)')
    show('![圖|200](https://a.test/x.png)')
    expect(mounted).toEqual(['https://a.test/x.png', 'https://a.test/y.png', 'https://a.test/x.png'])
    expect(released.sort()).toEqual(['https://a.test/x.png', 'https://a.test/y.png'])
  })

  it('重複的區塊照順序沿用；destroy 清掉所有媒體', () => {
    const { el, m, show, released } = setup()
    show('同樣\n\n同樣\n\n![圖](https://a.test/x.png)')
    const [a, b] = [...el.querySelectorAll('p')]
    show('同樣\n\n中間\n\n同樣\n\n![圖](https://a.test/x.png)')
    const ps = [...el.querySelectorAll('p')]
    expect(ps[0]).toBe(a)
    expect(ps[2]).toBe(b)
    m.destroy()
    expect(released).toEqual(['https://a.test/x.png'])
  })
})
