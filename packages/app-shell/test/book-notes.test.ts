import { createNode, readTree, trashNode } from '@share-doc/model'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { captureMarkdown, ensureBookNote, excerptMarkdown, formatBookLink, isBookLink, parseBookLink, positionToRow, rowToPosition, tidySelection, useReader, viewWhenNoText } from '../src/book-notes'
import type { BookMeta } from '../src/books'

const ID = 'ab12'.repeat(16)
const book = (over: Partial<BookMeta> = {}): BookMeta => ({
  id: ID, format: 'epub', title: '深度學習', author: '', fileName: 'dl.epub', size: 1, added: 0, opened: null, position: null, progress: 0, cover: null, ...over,
})

describe('連回書裡的連結', () => {
  it('只帶 ID 的前 40 個字元（完整的 64 個十六進位字元會被 blob 回收當成 blob ID）', () => {
    const link = formatBookLink(ID, { index: 2, fraction: 0.34567 })
    expect(link).toBe(`book:${ID.slice(0, 40)}#i=2&f=0.346`)
    expect(link).not.toMatch(/[0-9a-f]{64}/)
    expect(isBookLink(link)).toBe(true)
    expect(isBookLink('https://example.com/book:1')).toBe(false)
  })

  it('解析回來；沒有位置、亂寫的位置', () => {
    expect(parseBookLink(formatBookLink(ID, { index: 2, fraction: 0.35 }))).toEqual({ id: ID.slice(0, 40), position: { index: 2, fraction: 0.35 } })
    expect(parseBookLink(formatBookLink(ID, null))).toEqual({ id: ID.slice(0, 40), position: null })
    expect(parseBookLink(`book:${ID}#i=-1&f=9`)).toEqual({ id: ID, position: null })
    expect(parseBookLink(`book:${ID}#i=3&f=9`)?.position).toEqual({ index: 3, fraction: 1 })
    expect(parseBookLink('book:not-hex')).toBeNull()
    expect(parseBookLink('https://example.com')).toBeNull()
  })

  it('位置放進網址的第三段', () => {
    expect(positionToRow({ index: 12, fraction: 0.3456 })).toBe('i12-f346')
    expect(rowToPosition('i12-f346')).toEqual({ index: 12, fraction: 0.346 })
    expect(rowToPosition('i0-f0')).toEqual({ index: 0, fraction: 0 })
    for (const bad of [null, '', 'row1', 'i1', 'i1-f', 'i-1-f2']) expect(rowToPosition(bad)).toBeNull()
  })
})

describe('tidySelection', () => {
  it('PDF 每行後面的換行接回同一段：中文不加空白，英文補空白，連字號接回去', () => {
    expect(tidySelection('反向傳播是訓練\n神經網路的方法')).toBe('反向傳播是訓練神經網路的方法')
    expect(tidySelection('The quick brown\nfox jumps')).toBe('The quick brown fox jumps')
    expect(tidySelection('back-\npropagation')).toBe('backpropagation')
    expect(tidySelection('使用 GPU\n加速')).toBe('使用 GPU加速')
    expect(tidySelection('GPU\nacceleration 很快')).toBe('GPU acceleration 很快')
  })

  it('空一行才分段；前後的空白拿掉', () => {
    expect(tidySelection('  第一段\r\n第一段續\n\n\n第二段  \n')).toBe('第一段第一段續\n\n第二段')
    expect(tidySelection('   \n ')).toBe('')
  })
})

describe('excerptMarkdown', () => {
  it('引文加上連回書裡的一行；標籤裡的中括號要跳脫', () => {
    expect(excerptMarkdown({ text: '第一段\n\n第二段', label: '深度學習 · [第 3 章]', link: 'book:abc#i=2&f=0.100' })).toBe(
      '> 第一段\n>\n> 第二段\n>\n> — [深度學習 · \\[第 3 章\\]](book:abc#i=2&f=0.100)\n',
    )
  })
})

describe('captureMarkdown', () => {
  const blobId = 'a'.repeat(64)
  it('圖片、那一塊的文字、連回書裡的一行', () => {
    expect(captureMarkdown({ blobId, text: '圖裡的字', label: '深度學習 · 第 3 章', link: 'book:abc#i=2&f=0.100' })).toBe(
      `![深度學習 · 第 3 章](blob:${blobId})\n\n> 圖裡的字\n>\n> — [深度學習 · 第 3 章](book:abc#i=2&f=0.100)\n`,
    )
  })
  it('那一塊沒有文字（掃描的 PDF、插圖）：只有圖片和連結', () => {
    expect(captureMarkdown({ blobId, text: '', label: 'Book · p. 3', link: 'book:abc#i=2&f=0.000' })).toBe(`![Book · p. 3](blob:${blobId})\n\n— [Book · p. 3](book:abc#i=2&f=0.000)\n`)
  })
  it('替代文字裡不能有 | 和中括號（| 後面會被當成圖片大小）', () => {
    expect(captureMarkdown({ blobId, text: '', label: 'A|B [C]', link: 'book:abc#i=0&f=0.000' })).toBe(`![A B C](blob:${blobId})\n\n— [A|B \\[C\\]](book:abc#i=0&f=0.000)\n`)
  })
})

describe('ensureBookNote', () => {
  const store = new Map<string, string>()
  beforeEach(() => {
    store.clear()
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) })
  })
  const ws = (doc: Y.Doc) => ({ id: 'w', doc, tree: readTree(doc) })

  it('第一次建一篇跟書同名的筆記，之後用同一篇（改了標題也認得）', () => {
    const doc = new Y.Doc()
    const first = ensureBookNote(ws(doc), book())
    expect(first.created).toBe(true)
    expect(readTree(doc).get(first.id)).toMatchObject({ kind: 'note', title: '深度學習' })
    readTree(doc)
    doc.getMap<Y.Map<unknown>>('nodes').get(first.id)!.set('title', '深度學習讀書筆記')
    expect(ensureBookNote(ws(doc), book())).toEqual({ id: first.id, created: false })
    expect(readTree(doc).size).toBe(1)
  })

  it('已經有同名的筆記就用它；記得的那篇被丟進垃圾桶就換一篇', () => {
    const doc = new Y.Doc()
    const existing = createNode(doc, { kind: 'note', title: ' 深度學習 ' })
    createNode(doc, { kind: 'database', title: '深度學習' })
    expect(ensureBookNote(ws(doc), book())).toEqual({ id: existing, created: false })
    trashNode(doc, existing)
    const next = ensureBookNote(ws(doc), book())
    expect(next.created).toBe(true)
    expect(next.id).not.toBe(existing)
  })

  it('每個工作區、每本書各記各的', () => {
    const doc = new Y.Doc()
    const a = ensureBookNote(ws(doc), book())
    const other = ensureBookNote(ws(doc), book({ id: 'cd34'.repeat(16), title: '另一本' }))
    expect(other.created).toBe(true)
    expect(other.id).not.toBe(a.id)
    expect([...store.keys()].sort()).toEqual([`sd:book-note:w:${ID}`, `sd:book-note:w:${'cd34'.repeat(16)}`])
  })
})

describe('viewWhenNoText：正在看的那一頁沒有文字才自動附上畫面', () => {
  const shot = new Blob(['png'], { type: 'image/png' })
  const open = (part: { text: string; noTextHere?: boolean }, capture: (() => Promise<Blob | null>) | null = async () => shot) =>
    useReader.setState({ current: { bookId: ID, title: '書', read: async () => ({ label: '第 1 頁', ...part }), nav: { unit: 'page', where: () => ({ index: 0, total: 1, label: '第 1 頁' }), go: async () => ({ location: { index: 0, total: 1, label: '第 1 頁' }, text: '' }), toc: () => [] } }, capture })

  it('有文字不附；整段沒有文字、或只有這一頁沒有文字就附', async () => {
    open({ text: '第一頁的字' })
    expect(await viewWhenNoText()).toBeNull()
    open({ text: '' })
    expect(await viewWhenNoText()).toBe(shot)
    open({ text: '[Page 1]\n前一頁的字', noTextHere: true })
    expect(await viewWhenNoText()).toBe(shot)
  })

  it('不能擷取（Web 版）、閱讀區看不見、擷取失敗、沒有開書：不附，照樣可以送出', async () => {
    open({ text: '' }, null)
    expect(await viewWhenNoText()).toBeNull()
    open({ text: '' }, async () => null)
    expect(await viewWhenNoText()).toBeNull()
    open({ text: '' }, async () => Promise.reject(new Error('boom')))
    expect(await viewWhenNoText()).toBeNull()
    useReader.setState({ current: null, capture: async () => shot })
    expect(await viewWhenNoText()).toBeNull()
  })
})
