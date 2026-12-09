import { describe, expect, it } from 'vitest'
import { bookIdOf, bookPage, bookProgress, BOOKS_PAGE, bookTitle, clampFont, clampZoom, FONT_DEFAULT, FONT_MAX, FONT_MIN, isSpecialPage, sortBooks, usablePdfTitle, ZOOM_MAX, ZOOM_MIN, type BookMeta } from '../src/books'
import { parseRoute, formatRoute } from '@share-doc/host-api'

const book = (over: Partial<BookMeta>): BookMeta => ({
  id: 'a', format: 'epub', title: '書', author: '', fileName: 'book.epub', size: 1, added: 0, opened: null, position: null, progress: 0, cover: null, ...over,
})

describe('書的頁面 ID', () => {
  const id = 'a'.repeat(64)

  it('書架和書都是特殊頁面，放得進網址', () => {
    expect(isSpecialPage(BOOKS_PAGE)).toBe(true)
    expect(isSpecialPage(bookPage(id))).toBe(true)
    expect(isSpecialPage('n1')).toBe(false)
    for (const doc of [BOOKS_PAGE, bookPage(id)]) expect(parseRoute(formatRoute({ workspace: 'w', doc, row: null }))?.doc).toBe(doc)
  })

  it('從頁面 ID 取回書的 ID', () => {
    expect(bookIdOf(bookPage(id))).toBe(id)
    expect(bookIdOf(BOOKS_PAGE)).toBeNull()
    expect(bookIdOf(':book:')).toBeNull()
    expect(bookIdOf('n1')).toBeNull()
    expect(bookIdOf(null)).toBeNull()
  })
})

describe('bookProgress', () => {
  it('讀完的章加上這一章的比例', () => {
    expect(bookProgress({ index: 0, fraction: 0 }, 4)).toBe(0)
    expect(bookProgress({ index: 1, fraction: 0.5 }, 4)).toBe(0.375)
    expect(bookProgress({ index: 3, fraction: 1 }, 4)).toBe(1)
  })

  it('沒有位置、超出範圍的值不會算出怪數字', () => {
    expect(bookProgress(null, 4)).toBe(0)
    expect(bookProgress({ index: 0, fraction: 0.5 }, 0)).toBe(0)
    expect(bookProgress({ index: 9, fraction: 2 }, 4)).toBe(1)
    expect(bookProgress({ index: 0, fraction: Number.NaN }, 4)).toBe(0)
  })
})

describe('書架', () => {
  it('最近讀的在前面，沒讀過的照加入時間', () => {
    const list = [book({ id: 'old', added: 1 }), book({ id: 'new', added: 5 }), book({ id: 'read', added: 2, opened: 3 }), book({ id: 'reading', added: 0, opened: 9 })]
    expect(sortBooks(list).map((b) => b.id)).toEqual(['reading', 'read', 'new', 'old'])
  })

  it('沒有書名就用檔名', () => {
    expect(bookTitle(book({ title: ' 書名 ' }))).toBe('書名')
    expect(bookTitle(book({ title: '', fileName: '我的 書.v2.epub' }))).toBe('我的 書.v2')
  })
})

describe('字體大小', () => {
  it('限制在範圍內、對齊到 10%', () => {
    expect(clampFont(104)).toBe(100)
    expect(clampFont(0)).toBe(FONT_MIN)
    expect(clampFont(999)).toBe(FONT_MAX)
    expect(clampFont(Number.NaN)).toBe(FONT_DEFAULT)
  })
})

describe('PDF', () => {
  it('縮放限制在範圍內、對齊到 10%', () => {
    expect(clampZoom(104)).toBe(100)
    expect(clampZoom(1)).toBe(ZOOM_MIN)
    expect(clampZoom(9999)).toBe(ZOOM_MAX)
    expect(clampZoom(Number.NaN)).toBe(100)
  })

  it('轉檔軟體填的標題不用（改顯示檔名）', () => {
    expect(usablePdfTitle(' 深度學習 ')).toBe('深度學習')
    for (const junk of ['Microsoft Word - 報告.doc', 'untitled', 'Untitled', 'report.docx', 'slides.pptx', 'PowerPoint Presentation', 'paper.dvi']) expect(usablePdfTitle(junk)).toBe('')
    expect(usablePdfTitle('PowerPoint Presentation Tips')).toBe('PowerPoint Presentation Tips')
  })
})
