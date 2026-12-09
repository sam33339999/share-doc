import { expect, test, type Page } from '@playwright/test'
import { epubBytes } from '../../../packages/media/test/epub-fixture'
import { pdfBytes } from '../../../packages/media/test/pdf-fixture'
import { cleanup, launch, type Launched } from './fixtures'

// 書架和 EPUB／PDF 閱讀器（只有桌面版）：加入書、打開、目錄、書裡的連結、字體大小和縮放、記住讀到哪、移除。
// 書存在這台裝置（renderer 的 IndexedDB），不進工作區。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const epubFile = (name: string, opts: Parameters<typeof epubBytes>[0] = {}) => ({ name, mimeType: 'application/epub+zip', buffer: Buffer.from(epubBytes(opts)) })

/** 目前這一章的文件（等那一章載完）。 */
const chapter = async (page: Page, index: number) => {
  await expect(page.getByTestId('book-frame')).toHaveAttribute('data-ready', String(index))
  return page.frameLocator('[data-testid="book-frame"]')
}
const scrollTop = (page: Page) => page.getByTestId('book-frame').evaluate((f: HTMLIFrameElement) => f.contentDocument!.scrollingElement!.scrollTop)

async function addBook(page: Page, name = '測試.epub') {
  await page.getByTestId('open-books').click()
  await expect(page.getByTestId('books-page')).toBeVisible()
  await page.getByTestId('book-file').setInputFiles(epubFile(name))
  await expect(page.getByTestId('book-card')).toHaveCount(1)
}

test('書架：加入 EPUB、重複的不會多一本、不是書和有 DRM 的會說明、移除', async () => {
  const { page } = s
  await page.getByTestId('open-books').click()
  await expect(page.getByTestId('books-empty')).toBeVisible()
  await expect(page.getByTestId('books-hint')).toContainText('只存在這台電腦')

  await page.getByTestId('book-file').setInputFiles(epubFile('測試.epub'))
  const card = page.getByTestId('book-card')
  await expect(card).toHaveCount(1)
  await expect(card.getByTestId('book-title')).toHaveText('測試之書')
  await expect(card.getByTestId('book-author')).toHaveText('王小明、Jane Doe')
  await expect(card.getByTestId('book-progress')).toHaveText('還沒讀')
  await expect(card.getByTestId('book-cover')).toBeVisible()
  await expect(page.getByText('已加入《測試之書》')).toBeVisible()

  // 同一個檔案（內容一樣）換個檔名再加一次
  await page.getByTestId('book-file').setInputFiles(epubFile('另一個檔名.epub'))
  await expect(page.getByText('《測試之書》已經在書架上')).toBeVisible()
  await expect(card).toHaveCount(1)

  await page.getByTestId('book-file').setInputFiles({ name: '筆記.epub', mimeType: 'application/epub+zip', buffer: Buffer.from('不是 zip') })
  await expect(page.getByText('「筆記.epub」不是 EPUB 或 PDF 檔')).toBeVisible()
  await page.getByTestId('book-file').setInputFiles(epubFile('鎖住的.epub', { encryption: 'drm' }))
  await expect(page.getByText('「鎖住的.epub」有 DRM 保護，打不開')).toBeVisible()
  await expect(card).toHaveCount(1)

  await card.getByTestId('book-remove').click()
  await page.getByTestId('book-remove-confirm').click()
  await expect(page.getByTestId('books-empty')).toBeVisible()
})

test('閱讀器：章節內容、目錄、書裡的連結、上一章下一章', async () => {
  const { page } = s
  const errors: string[] = []
  page.on('console', (m) => /Content Security Policy|Refused to/i.test(m.text()) && errors.push(m.text()))
  await addBook(page)
  await page.getByTestId('book-open').click()
  await expect(page.getByTestId('book-reader-title')).toHaveText('測試之書')
  await expect(page).toHaveTitle('測試之書 - share-doc')

  let doc = await chapter(page, 0)
  await expect(doc.locator('h1')).toHaveText('開始')
  await expect(doc.locator('#first')).toHaveText('第一章的內容。錨點後面的字還在。')
  await expect(page.getByTestId('book-chapter-title')).toHaveText('第一章　開始')
  await expect(page.getByTestId('book-position')).toContainText('第 1 / 3 節')
  // 書的樣式和圖片都有載入；腳本沒有跑
  await expect(doc.locator('h1')).toHaveCSS('color', 'rgb(1, 2, 3)')
  expect(await doc.locator('#pic').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1)
  expect(await doc.locator('html').evaluate(() => document.title)).toBe('')
  await expect(page.getByTestId('book-prev')).toBeDisabled()

  // 目錄：跳到第二章的小節（章裡的某個位置）
  await page.getByTestId('book-toc').click()
  const items = page.getByTestId('book-toc-item')
  await expect(items).toHaveText(['第一章　開始', '第二章　中間', '第二章的小節', '第三章　結尾'])
  await expect(items.nth(0)).toHaveAttribute('aria-current', 'true')
  await items.nth(2).click()
  doc = await chapter(page, 1)
  await expect(doc.locator('h1')).toHaveText('中間')
  await expect(doc.locator('#part')).toBeInViewport()
  expect(await scrollTop(page)).toBeGreaterThan(500)
  await expect(page.getByTestId('book-chapter-title')).toHaveText('第二章　中間')

  // 上一章、下一章
  await page.getByTestId('book-next').click()
  doc = await chapter(page, 2)
  await expect(doc.locator('h1')).toHaveText('結尾')
  await expect(page.getByTestId('book-next')).toBeDisabled()
  await page.getByTestId('book-prev').click()
  await page.getByTestId('book-prev').click()
  doc = await chapter(page, 0)

  // 書裡的連結：換到另一章的那個位置（框架本身沒有被導覽走）
  await doc.locator('#to-ch2').click()
  doc = await chapter(page, 1)
  await expect(doc.locator('#part')).toBeInViewport()

  // 焦點在書裡時，方向鍵換章，App 的快捷鍵也還能用
  await doc.locator('h1').click({ force: true })
  await page.keyboard.press('ArrowRight')
  doc = await chapter(page, 2)
  await page.keyboard.press('ArrowLeft')
  doc = await chapter(page, 1)
  await doc.locator('body').click({ position: { x: 5, y: 5 } })
  await page.keyboard.press('ControlOrMeta+k')
  await expect(page.getByTestId('command-palette')).toBeVisible()
  await page.keyboard.press('Escape')

  expect(errors).toEqual([])
})

test('閱讀器：字體大小、記住讀到哪（重開 App 還在）', async () => {
  const { page } = s
  await addBook(page)
  await page.getByTestId('book-open').click()
  let doc = await chapter(page, 0)

  // 字體：預設 110%，調大兩次，書裡的字跟著變大
  const fontSize = () => doc.locator('html').evaluate((el) => getComputedStyle(el).fontSize)
  await expect(page.getByTestId('book-font-size')).toHaveText('110%')
  expect(await fontSize()).toBe('17.6px')
  await page.getByTestId('book-font-larger').click()
  await page.getByTestId('book-font-larger').click()
  await expect(page.getByTestId('book-font-size')).toHaveText('130%')
  await expect.poll(fontSize).toBe('20.8px')

  // 換到第二章、往下捲
  await page.getByTestId('book-next').click()
  doc = await chapter(page, 1)
  await page.getByTestId('book-frame').evaluate((f: HTMLIFrameElement) => {
    const el = f.contentDocument!.scrollingElement!
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2
  })
  const before = await scrollTop(page)
  expect(before).toBeGreaterThan(500)
  await expect(page.getByTestId('book-position')).toContainText('第 2 / 3 節 · 全書 50%')

  // 回書架：進度寫回去了
  await page.getByTestId('book-back').click()
  await expect(page.getByTestId('book-progress')).toHaveText('讀到 50%')

  // 重開 App：書還在，打開回到同一章、同一個位置，字體大小也記得
  await s.app.close()
  s = await launch(s.userData)
  const again = s.page
  await again.getByTestId('open-books').click()
  await expect(again.getByTestId('book-progress')).toHaveText('讀到 50%')
  await again.getByTestId('book-open').click()
  doc = await chapter(again, 1)
  await expect(doc.locator('h1')).toHaveText('中間')
  await expect(again.getByTestId('book-font-size')).toHaveText('130%')
  expect(Math.abs((await scrollTop(again)) - before)).toBeLessThan(40)
})

test('書不在這台裝置：說明原因，可以回書架；指令面板找得到書架', async () => {
  const { page } = s
  await page.evaluate(() => (location.hash = `${location.hash.split('/').slice(0, 2).join('/')}/${encodeURIComponent(`:book:${'0'.repeat(64)}`)}`))
  await expect(page.getByTestId('book-missing')).toContainText('這本書不在這台裝置上')
  await page.getByTestId('book-back').click()
  await expect(page.getByTestId('books-page')).toBeVisible()

  await page.getByTestId('new-note').click()
  await expect(page.getByTestId('books-page')).toBeHidden()
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('書架')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('books-page')).toBeVisible()
})

const pdfFile = (name: string, opts: Parameters<typeof pdfBytes>[0] = {}) => ({ name, mimeType: 'application/pdf', buffer: Buffer.from(pdfBytes(opts)) })
const pdfPage = (page: Page, n: number) => page.locator(`[data-testid="pdf-page"][data-page="${n}"]`)
const pdfScrollTop = (page: Page) => page.getByTestId('pdf-scroller').evaluate((el) => el.scrollTop)

test('PDF：加入書架（封面是第一頁）、頁面和可以選的文字、目錄、跳頁、縮放、記住讀到哪', async () => {
  const { page } = s
  const errors: string[] = []
  page.on('console', (m) => /Content Security Policy|Refused to|fake worker/i.test(m.text()) && errors.push(m.text()))
  await page.getByTestId('open-books').click()
  await page.getByTestId('book-file').setInputFiles(pdfFile('報告.pdf', { pages: 12 }))
  const card = page.getByTestId('book-card')
  await expect(card).toHaveCount(1)
  await expect(card.getByTestId('book-title')).toHaveText('Test PDF')
  await expect(card.getByTestId('book-author')).toHaveText('Jane Doe')
  await expect(card.getByTestId('book-cover')).toBeVisible()

  // pdf.js 附的字元對照表讀得到（中日韓的 PDF 要用；跟 pdf.js 一樣用 XHR 讀 App 自己的檔案）
  const cmap = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const r = new XMLHttpRequest()
        r.open('GET', new URL('pdfjs/cmaps/UniCNS-UTF16-H.bcmap', document.baseURI).href)
        r.responseType = 'arraybuffer'
        r.onloadend = () => resolve((r.response as ArrayBuffer | null)?.byteLength ?? 0)
        r.send()
      }),
  )
  expect(cmap).toBeGreaterThan(1000)

  await card.getByTestId('book-open').click()
  await expect(page.getByTestId('book-reader')).toHaveAttribute('data-format', 'pdf')
  await expect(page.getByTestId('pdf-scroller')).toHaveAttribute('data-ready', 'true')
  await expect(page.getByTestId('book-reader-title')).toHaveText('Test PDF')
  await expect(pdfPage(page, 1)).toHaveAttribute('data-page', '1')
  await expect(pdfPage(page, 1).locator('[data-rendered]')).toBeVisible()
  await expect(pdfPage(page, 1).locator('.textLayer span').first()).toHaveText('Page 1 text of the test book')
  await expect(page.getByTestId('book-chapter-title')).toHaveText('Chapter One')
  await expect(page.getByTestId('pdf-page-input')).toHaveValue('1')
  await expect(page.getByTestId('book-position')).toContainText('/ 12 頁')
  // 只畫畫面附近的頁，不是 12 頁全畫
  expect(await page.getByTestId('pdf-page').count()).toBeLessThan(6)

  // 文字可以選（疊在頁面上的文字圖層）
  const line = (await pdfPage(page, 1).locator('.textLayer span').first().boundingBox())!
  await page.mouse.move(line.x + 2, line.y + line.height / 2)
  await page.mouse.down()
  await page.mouse.move(line.x + line.width - 2, line.y + line.height / 2, { steps: 5 })
  await page.mouse.up()
  expect(await page.evaluate(() => getSelection()?.toString())).toBe('Page 1 text of the test book')

  // 下一頁、跳到第 7 頁、目錄跳到最後一章
  await page.getByTestId('book-next').click()
  await expect(page.getByTestId('pdf-page-input')).toHaveValue('2')
  await page.getByTestId('pdf-page-input').fill('7')
  await page.getByTestId('pdf-page-input').press('Enter')
  await expect(pdfPage(page, 7).locator('.textLayer span').first()).toHaveText('Page 7 text of the test book')
  await expect(pdfPage(page, 7)).toBeInViewport()
  await page.getByTestId('book-toc').click()
  await expect(page.getByTestId('book-toc-item')).toHaveText(['Chapter One', 'Last Chapter'])
  await page.getByTestId('book-toc-item').nth(1).click()
  await expect(page.getByTestId('pdf-page-input')).toHaveValue('12')
  await expect(page.getByTestId('book-chapter-title')).toHaveText('Last Chapter')
  await expect(page.getByTestId('book-next')).toBeDisabled()

  // 縮放：頁面變寬，還是在同一頁
  await page.getByTestId('pdf-page-input').fill('5')
  await page.getByTestId('pdf-page-input').press('Enter')
  await expect(pdfPage(page, 5).locator('[data-rendered]')).toBeVisible()
  const width = async () => (await pdfPage(page, 5).boundingBox())!.width
  const before = await width()
  await expect(page.getByTestId('book-font-size')).toHaveText('100%')
  await page.getByTestId('book-font-smaller').click()
  await page.getByTestId('book-font-smaller').click()
  await expect(page.getByTestId('book-font-size')).toHaveText('80%')
  await expect.poll(width).toBeCloseTo(before * 0.8, -1)
  await expect(page.getByTestId('pdf-page-input')).toHaveValue('5')

  // 往下捲半頁，回書架看進度，重開 App 回到同一個地方
  await page.getByTestId('pdf-scroller').evaluate((el) => (el.scrollTop += 300))
  const top = await pdfScrollTop(page)
  await page.getByTestId('book-back').click()
  await expect(page.getByTestId('book-progress')).toHaveText(/讀到 3\d%/)
  await s.app.close()
  s = await launch(s.userData)
  const again = s.page
  await again.getByTestId('open-books').click()
  await again.getByTestId('book-open').click()
  await expect(again.getByTestId('pdf-scroller')).toHaveAttribute('data-ready', 'true')
  await expect(again.getByTestId('pdf-page-input')).toHaveValue('5')
  await expect(again.getByTestId('book-font-size')).toHaveText('80%')
  expect(Math.abs((await pdfScrollTop(again)) - top)).toBeLessThan(40)

  expect(errors).toEqual([])
})

test('書架：EPUB 和 PDF 放在一起，不是書的檔案會說明', async () => {
  const { page } = s
  await page.getByTestId('open-books').click()
  await page.getByTestId('book-file').setInputFiles([epubFile('小說.epub'), pdfFile('Microsoft Word - 報告.pdf', { title: 'Microsoft Word - report.doc' }), { name: '圖.png', mimeType: 'image/png', buffer: Buffer.from('PNG') }])
  await expect(page.getByTestId('book-card')).toHaveCount(2)
  // PDF 的標題是轉檔軟體填的：改顯示檔名
  await expect(page.getByTestId('book-title')).toHaveText(['Microsoft Word - 報告', '測試之書'])
  await expect(page.getByText('「圖.png」不是 EPUB 或 PDF 檔')).toBeVisible()
})
