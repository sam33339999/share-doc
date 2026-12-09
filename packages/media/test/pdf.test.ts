import { describe, expect, it } from 'vitest'
import { looksLikePdf, openPdf, PDF_LAYER_CSS, PdfError } from '../src/pdf'
import { epubBytes } from './epub-fixture'
import { pdfBytes } from './pdf-fixture'

const style = document.createElement('style')
style.textContent = PDF_LAYER_CSS
document.head.appendChild(style)

describe('looksLikePdf', () => {
  it('看檔案開頭', () => {
    expect(looksLikePdf(pdfBytes())).toBe(true)
    expect(looksLikePdf(epubBytes())).toBe(false)
    expect(looksLikePdf(new Uint8Array())).toBe(false)
  })
})

describe('openPdf', () => {
  it('書名、作者、頁數、目錄', async () => {
    const pdf = await openPdf(pdfBytes({ pages: 5 }))
    expect(pdf.info).toEqual({ title: 'Test PDF', author: 'Jane Doe' })
    expect(pdf.pages).toBe(5)
    expect(await pdf.toc()).toEqual([
      { label: 'Chapter One', page: 0, depth: 0 },
      { label: 'Last Chapter', page: 4, depth: 0 },
    ])
    expect(await pdf.size(0)).toEqual({ width: 300, height: 400 })
    pdf.close()
  })

  it('沒有目錄的 PDF：空的清單', async () => {
    const pdf = await openPdf(pdfBytes({ noOutline: true }))
    expect(await pdf.toc()).toEqual([])
    pdf.close()
  })

  it('每一頁的文字', async () => {
    const pdf = await openPdf(pdfBytes())
    expect(await pdf.text(0)).toBe('Page 1 text of the test book')
    expect(await pdf.text(2)).toBe('Page 3 text of the test book')
    pdf.close()
  })

  it('畫一頁：canvas 上有東西、文字圖層可以選、位置跟著縮放', async () => {
    const pdf = await openPdf(pdfBytes())
    const host = document.createElement('div')
    host.style.cssText = 'width:600px;height:800px'
    document.body.appendChild(host)
    await pdf.render(1, host, 2).done
    const canvas = host.querySelector('canvas')!
    expect(canvas.width).toBeGreaterThanOrEqual(600)
    const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data
    let inked = 0
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i + 3]! > 0 && pixels[i]! < 128) inked++
    expect(inked).toBeGreaterThan(50)
    const span = host.querySelector<HTMLElement>('.textLayer span')!
    expect(span.textContent).toBe('Page 2 text of the test book')
    // 文字在頁面上的位置：PDF 座標 (40, 340)、頁高 400、縮放 2 → 左邊 80px，基線在 120px 附近
    const box = span.getBoundingClientRect()
    const origin = host.getBoundingClientRect()
    expect(Math.abs(box.left - origin.left - 80)).toBeLessThan(3)
    expect(box.bottom - origin.top).toBeGreaterThan(100)
    expect(box.top - origin.top).toBeLessThan(120)
    pdf.close()
  })

  it('取消還沒畫完的頁：不會留下東西，也不會丟錯', async () => {
    const pdf = await openPdf(pdfBytes())
    const host = document.createElement('div')
    const r = pdf.render(0, host, 1)
    r.cancel()
    await r.done
    expect(host.childElementCount).toBe(0)
    pdf.close()
  })

  it('封面：第一頁縮成 JPEG', async () => {
    const pdf = await openPdf(pdfBytes())
    const cover = await pdf.cover(150)
    expect(cover?.type).toBe('image/jpeg')
    const bitmap = await createImageBitmap(cover!)
    expect([bitmap.width, bitmap.height]).toEqual([150, 200])
    pdf.close()
  })

  it('不是 PDF 的檔案', async () => {
    await expect(openPdf(new TextEncoder().encode('這不是 PDF'))).rejects.toBeInstanceOf(PdfError)
  })
})
