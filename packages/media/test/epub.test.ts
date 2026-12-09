import { strToU8, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { EpubError, openEpub, resolveEpubPath } from '../src/epub'
import { epubBytes, epubFiles } from './epub-fixture'

const code = (fn: () => unknown) => {
  try {
    fn()
  } catch (e) {
    return e instanceof EpubError ? e.code : String(e)
  }
  return null
}

/** 把一章放進跟閱讀器一樣的沙盒 iframe，等它載完。 */
async function mount(html: string) {
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', 'allow-same-origin')
  frame.style.cssText = 'width:600px;height:400px'
  const loaded = new Promise((r) => frame.addEventListener('load', r, { once: true }))
  frame.srcdoc = html
  document.body.appendChild(frame)
  await loaded
  return frame.contentDocument!
}

describe('resolveEpubPath', () => {
  it('相對路徑、..、#、編碼過的字元', () => {
    expect(resolveEpubPath('OEBPS/content.opf', 'text/ch%201.xhtml')).toEqual({ path: 'OEBPS/text/ch 1.xhtml', fragment: null })
    expect(resolveEpubPath('OEBPS/text/ch1.xhtml', '../img/a.png')).toEqual({ path: 'OEBPS/img/a.png', fragment: null })
    expect(resolveEpubPath('OEBPS/text/ch1.xhtml', 'ch2.xhtml#part')).toEqual({ path: 'OEBPS/text/ch2.xhtml', fragment: 'part' })
    expect(resolveEpubPath('OEBPS/text/ch1.xhtml', '#top')).toEqual({ path: 'OEBPS/text/ch1.xhtml', fragment: 'top' })
    expect(resolveEpubPath('a/b.xhtml', '../../../c.png')).toEqual({ path: 'c.png', fragment: null })
  })

  it('外部網址不解', () => {
    for (const href of ['https://example.com/a', 'mailto:a@example.com', 'data:image/png;base64,AA', '//example.com/a']) expect(resolveEpubPath('a/b.xhtml', href)).toBeNull()
  })
})

describe('openEpub', () => {
  it('書名、作者、章節順序、封面', () => {
    const book = openEpub(epubBytes())
    expect(book.info).toEqual({ title: '測試之書', author: '王小明、Jane Doe', language: 'zh-Hant' })
    expect(book.spine).toEqual(['OEBPS/text/ch 1.xhtml', 'OEBPS/text/ch2.xhtml', 'OEBPS/text/ch3.xhtml'])
    expect(book.cover()?.mime).toBe('image/png')
    expect(book.cover()?.data.length).toBeGreaterThan(20)
  })

  it('目錄：EPUB 3 的 nav（只認 toc 那一個，含巢狀）', () => {
    expect(openEpub(epubBytes()).toc).toEqual([
      { label: '第一章　開始', path: 'OEBPS/text/ch 1.xhtml', fragment: null, depth: 0 },
      { label: '第二章　中間', path: 'OEBPS/text/ch2.xhtml', fragment: null, depth: 0 },
      { label: '第二章的小節', path: 'OEBPS/text/ch2.xhtml', fragment: 'part', depth: 1 },
      { label: '第三章　結尾', path: 'OEBPS/text/ch3.xhtml', fragment: null, depth: 0 },
    ])
  })

  it('目錄：沒有 nav 就用 NCX', () => {
    expect(openEpub(epubBytes({ ncxOnly: true })).toc.map((i) => [i.label, i.depth, i.fragment])).toEqual([
      ['NCX 第一章', 0, null],
      ['NCX 第二章', 0, null],
      ['NCX 小節', 1, 'part'],
      ['NCX 第三章', 0, null],
    ])
  })

  it('不是 EPUB、壞掉的、有 DRM 的各有錯誤代碼', () => {
    expect(code(() => openEpub(strToU8('這不是 zip')))).toBe('not-epub')
    expect(code(() => openEpub(zipSync({ 'a.txt': strToU8('zip 但不是書') })))).toBe('not-epub')
    const noOpf = epubFiles()
    delete noOpf['OEBPS/content.opf']
    expect(code(() => openEpub(zipSync(noOpf)))).toBe('broken')
    expect(code(() => openEpub(epubBytes({ encryption: 'drm' })))).toBe('encrypted')
  })

  it('只有字型混淆不算 DRM：打得開，那個字型當成沒有', () => {
    const book = openEpub(epubBytes({ encryption: 'font' }))
    const chapter = book.chapter(0)
    expect(chapter.html).not.toContain('data:font/woff2')
    chapter.release()
  })
})

describe('章節', () => {
  it('自我結束的標籤照 XHTML 讀：後面的內容還在', async () => {
    const chapter = openEpub(epubBytes()).chapter(0)
    const doc = await mount(chapter.html)
    expect(doc.querySelector('h1')?.textContent).toBe('開始')
    expect(doc.getElementById('first')?.textContent).toBe('第一章的內容。錨點後面的字還在。')
    expect(doc.getElementById('anchor')?.childNodes.length).toBe(0)
    expect(doc.getElementById('end')?.parentElement).toBe(doc.body)
    expect(doc.documentElement.lang).toBe('zh-Hant')
    expect(doc.body.className).toBe('chapter')
    expect(chapter.text).toContain('第一章的內容。')
    chapter.release()
  })

  it('樣式表貼進來（含 @import），圖片是 blob:、字型是 data:，找不到的檔案不會連出去', async () => {
    const chapter = openEpub(epubBytes()).chapter(0, { css: 'html { font-size: 130% }' })
    const doc = await mount(chapter.html)
    const win = doc.defaultView!
    const h1 = win.getComputedStyle(doc.querySelector('h1')!)
    expect(h1.color).toBe('rgb(1, 2, 3)')
    expect(h1.backgroundImage).toMatch(/^url\("blob:/)
    expect(win.getComputedStyle(doc.getElementById('first')!).textIndent).not.toBe('0px')
    expect(win.getComputedStyle(doc.documentElement).fontSize).toBe('20.8px')
    expect(chapter.html).toContain('data:font/woff2;base64,AQIDBA==')
    expect(chapter.html).not.toContain('nope.png')
    const pic = doc.getElementById('pic') as HTMLImageElement
    expect(pic.src).toMatch(/^blob:/)
    expect(pic.naturalWidth).toBe(1)
    // 外部圖片：不載入
    expect((doc.getElementById('remote') as HTMLImageElement).getAttribute('src')).toBe('data:,')
    chapter.release()
  })

  it('腳本不會跑：<script> 拿掉、on* 屬性拿掉', async () => {
    const chapter = openEpub(epubBytes()).chapter(0)
    const doc = await mount(chapter.html)
    expect(doc.querySelector('script')).toBeNull()
    expect(doc.title).toBe('')
    expect(doc.getElementById('pic')?.hasAttribute('onclick')).toBe(false)
    expect(chapter.html).not.toContain('alert(1)')
    // 正文裡長得像屬性的字不會被動到
    expect(doc.getElementById('prose')?.textContent).toBe('他寫了 onclick="x" 這幾個字')
    chapter.release()
  })

  it('SVG 裡的圖（xlink:href）也換成 blob:', async () => {
    const chapter = openEpub(epubBytes()).chapter(2)
    const doc = await mount(chapter.html)
    expect(doc.getElementById('svg-img')?.getAttribute('href')).toMatch(/^blob:/)
    chapter.release()
  })

  it('release 收回 blob: 網址', async () => {
    const chapter = openEpub(epubBytes()).chapter(0)
    const url = /blob:http[^"')]+/.exec(chapter.html)![0]
    const loads = (src: string) =>
      new Promise<boolean>((resolve) => {
        const img = new Image()
        img.onload = () => resolve(true)
        img.onerror = () => resolve(false)
        img.src = src
      })
    expect(await loads(url)).toBe(true)
    chapter.release()
    expect(await loads(url)).toBe(false)
  })
})
