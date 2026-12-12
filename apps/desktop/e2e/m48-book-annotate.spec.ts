import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { epubBytes } from '../../../packages/media/test/epub-fixture'
import { pdfBytes } from '../../../packages/media/test/pdf-fixture'
import { cleanup, launch, type Launched } from './fixtures'
import { editor, treeItem } from './helpers'

// 標示並截圖：在閱讀器的畫面上畫螢光筆、箭頭、圓圈（不存在書上），完成時畫面連同標示變成一張圖，
// 存進這本書的讀書筆記（附上那一塊的文字和連回書裡的連結）或拿去問 AI。

type Part = { type: string; text?: string; image_url?: { url: string } }
let server: Server
let base = ''
const seen: Part[][] = []

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => resolve(b))
  })

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = JSON.parse((await read(req)) || '{}') as { messages?: { role: string; content: string | Part[] }[] }
    const user = body.messages?.findLast((x) => x.role === 'user')?.content
    seen.push(typeof user === 'string' ? [{ type: 'text', text: user }] : (user ?? []))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '圈起來的是標題。' } }] })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => void server.close())

let s: Launched
test.beforeEach(async () => {
  s = await launch()
  seen.length = 0
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function setUpAi(page: Page) {
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId('settings-tab-generative').click()
  const panel = settings.getByTestId('ai-generative')
  await panel.getByTestId('ai-generative-base-url').fill(`${base}/v1`)
  await panel.getByTestId('ai-generative-key').fill('sk-good')
  await panel.getByTestId('ai-generative-key-save').click()
  await expect(panel.getByTestId('ai-generative-key-status')).toHaveAttribute('data-saved', 'true')
  await panel.getByTestId('ai-generative-model').fill('test-model')
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
}

async function addAndOpen(page: Page, file: { name: string; mimeType: string; buffer: Buffer }) {
  await page.getByTestId('open-books').click()
  await page.getByTestId('book-file').setInputFiles(file)
  await expect(page.getByTestId('book-card')).toHaveCount(1)
  await page.getByTestId('book-open').click()
  await expect(page.getByTestId('book-reader')).toBeVisible()
}

interface Box {
  x: number
  y: number
  width: number
  height: number
}
async function drag(page: Page, from: [number, number], to: [number, number]) {
  await page.mouse.move(...from)
  await page.mouse.down()
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 })
  await page.mouse.move(...to, { steps: 4 })
  await page.mouse.up()
}
const boxOf = async (el: Locator): Promise<Box> => (await el.boundingBox())!

/** 這張圖的大小，和裡面有幾個像素是這個顏色（差一點點也算，縮放後邊緣會混色）。 */
const inspect = (img: Locator, rgb: [number, number, number]) =>
  img.evaluate(async (el, [r, g, b]) => {
    const image = el as HTMLImageElement
    if (!image.complete) await new Promise((done) => image.addEventListener('load', done, { once: true }))
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(image, 0, 0)
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    let hits = 0
    for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i]! - r!) < 12 && Math.abs(data[i + 1]! - g!) < 12 && Math.abs(data[i + 2]! - b!) < 12) hits++
    return { width: canvas.width, height: canvas.height, hits }
  }, rgb)

const RED: [number, number, number] = [0xef, 0x44, 0x44]
const BLUE: [number, number, number] = [0x3b, 0x82, 0xf6]

test('EPUB：畫螢光筆、箭頭、圓圈，存進讀書筆記的是一張有標示的圖，附那一塊的文字和回到書裡的連結', async () => {
  const { page } = s
  await addAndOpen(page, { name: '測試.epub', mimeType: 'application/epub+zip', buffer: Buffer.from(epubBytes()) })
  await expect(page.getByTestId('book-frame')).toHaveAttribute('data-ready', '0')
  const first = await boxOf(page.frameLocator('[data-testid="book-frame"]').locator('#first'))

  await page.getByTestId('book-annotate').click()
  const layer = page.getByTestId('book-annotate-layer')
  await expect(layer).toBeVisible()
  await expect(layer).toHaveAttribute('data-tool', 'highlight')
  const area = await boxOf(layer)

  // 螢光筆（預設、黃色）劃過第一段
  const midY = first.y + first.height / 2
  await drag(page, [first.x + 4, midY], [first.x + 200, midY])
  await expect(layer).toHaveAttribute('data-shapes', '1')
  await expect(layer.locator('[data-shape="highlight"]')).toHaveCount(1)

  // 紅色箭頭指著它、藍色圓圈
  await page.getByTestId('book-tool-arrow').click()
  await page.getByTestId('book-tool-color').nth(1).click()
  await drag(page, [first.x + 320, midY + 120], [first.x + 230, midY + 20])
  await page.getByTestId('book-tool-ellipse').click()
  await page.getByTestId('book-tool-color').nth(2).click()
  await drag(page, [first.x + 20, midY + 60], [first.x + 180, midY + 130])
  await expect(layer).toHaveAttribute('data-shapes', '3')

  // 多畫一筆再復原（按鈕和 Ctrl+Z 都可以）；點一下不算一筆
  await page.getByTestId('book-tool-box').click()
  await drag(page, [area.x + 30, area.y + area.height - 90], [area.x + 130, area.y + area.height - 30])
  await page.getByTestId('book-tool-pen').click()
  await drag(page, [area.x + 200, area.y + area.height - 90], [area.x + 260, area.y + area.height - 40])
  await expect(layer).toHaveAttribute('data-shapes', '5')
  await page.getByTestId('book-annotate-undo').click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(layer).toHaveAttribute('data-shapes', '3')
  await page.mouse.click(area.x + 300, area.y + area.height - 60)
  await expect(layer).toHaveAttribute('data-shapes', '3')

  await page.getByTestId('book-annotate-save').click()
  await expect(page.getByText('已建立讀書筆記〈測試之書〉並存入截圖')).toBeVisible()
  await expect(layer).toBeHidden()
  // 標示沒有留在書上：章節的內容沒有被改
  await expect(page.frameLocator('[data-testid="book-frame"]').locator('svg, [data-shape]')).toHaveCount(0)

  // 筆記：圖片、那一塊的文字（搜尋得到）、連回書裡
  await treeItem(page, '測試之書').click()
  await page.getByTestId('mode-source').click()
  const body = await editor(page).innerText()
  expect(body).toMatch(/!\[測試之書 · 第一章　開始\]\(blob:[0-9a-f]{64}\)/)
  expect(body).toContain('> 第一章的內容。')
  expect(body).toMatch(/> — \[測試之書 · 第一章　開始\]\(book:[0-9a-f]{40}#i=0&f=0\.\d{3}\)/)

  // 圖片就是當時的畫面（整個閱讀區）加上標示：有紅色的箭頭、藍色的圓圈，工具列沒被拍進去
  await page.getByTestId('mode-preview').click()
  const img = page.getByRole('img', { name: '測試之書 · 第一章　開始' })
  await expect(img).toBeVisible()
  const scale = await page.evaluate(() => devicePixelRatio)
  const red = await inspect(img, RED)
  expect(red.width).toBe(Math.round(area.width * scale))
  expect(red.height).toBe(Math.round(area.height * scale))
  expect(red.hits).toBeGreaterThan(200)
  expect((await inspect(img, BLUE)).hits).toBeGreaterThan(200)

  // 再存一張：接在同一篇
  await page.getByRole('link', { name: '測試之書 · 第一章　開始' }).click()
  await expect(page.getByTestId('book-frame')).toHaveAttribute('data-ready', '0')
  await page.getByTestId('book-annotate').click()
  await page.getByTestId('book-annotate-save').click()
  await expect(page.getByText('截圖已存進〈測試之書〉')).toBeVisible()
  await expect(treeItem(page, '測試之書')).toHaveCount(1)
})

test('EPUB：Esc 取消標示，什麼都不留；標示時書不會跟著捲', async () => {
  const { page } = s
  await addAndOpen(page, { name: '測試.epub', mimeType: 'application/epub+zip', buffer: Buffer.from(epubBytes()) })
  await expect(page.getByTestId('book-frame')).toHaveAttribute('data-ready', '0')
  await page.getByTestId('book-annotate').click()
  const layer = page.getByTestId('book-annotate-layer')
  const area = await boxOf(layer)
  await drag(page, [area.x + 100, area.y + 200], [area.x + 300, area.y + 200])
  await expect(layer).toHaveAttribute('data-shapes', '1')
  const top = () => page.frameLocator('[data-testid="book-frame"]').locator('html').evaluate((el) => el.scrollTop + (el.ownerDocument.body?.scrollTop ?? 0))
  const before = await top()
  await page.mouse.wheel(0, 600)
  await page.waitForTimeout(200)
  expect(await top()).toBe(before)
  await page.keyboard.press('Escape')
  await expect(layer).toBeHidden()
  await expect(page.getByTestId('book-reader')).toBeVisible()
  // 再打開是空的
  await page.getByTestId('book-annotate').click()
  await expect(layer).toHaveAttribute('data-shapes', '0')
})

test('PDF：只擷取框起來的範圍，拿去問 AI（圖片附在問題裡）；存進筆記時附上框裡的字和頁碼', async () => {
  const { page } = s
  // 小視窗（macOS、Windows 的 CI 就是）：AI 面板打開時閱讀區會被擠到沒有寬度
  // 800：再窄（768 以下）就是手機版面，AI 面板蓋滿畫面、側欄變抽屜，不是這裡要測的情況
  await s.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(800, 640))
  await setUpAi(page)
  await addAndOpen(page, { name: 'book.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdfBytes({ pages: 12 })) })
  await expect(page.getByTestId('pdf-scroller')).toHaveAttribute('data-ready', 'true')
  await page.getByTestId('pdf-page-input').fill('4')
  await page.getByTestId('pdf-page-input').press('Enter')
  const line = page.locator('[data-testid="pdf-page"][data-page="4"] .textLayer span').first()
  await expect(line).toHaveText('Page 4 text of the test book')
  const text = await boxOf(line)

  await page.getByTestId('book-annotate').click()
  const layer = page.getByTestId('book-annotate-layer')
  // 紅圈圈住那一行，再框出範圍
  await page.getByTestId('book-tool-ellipse').click()
  await page.getByTestId('book-tool-color').nth(1).click()
  await drag(page, [text.x - 10, text.y - 10], [text.x + text.width + 10, text.y + text.height + 10])
  await page.getByTestId('book-tool-crop').click()
  const crop: Box = { x: Math.round(text.x - 30), y: Math.round(text.y - 30), width: Math.round(text.width + 60), height: Math.round(text.height + 60) }
  await drag(page, [crop.x, crop.y], [crop.x + crop.width, crop.y + crop.height])
  await expect(page.getByTestId('book-annotate-crop')).toBeVisible()
  await expect(layer).toHaveAttribute('data-shapes', '1')

  await page.getByTestId('book-annotate-ask').click()
  await expect(layer).toBeHidden()
  const panel = page.getByTestId('ai-panel')
  await expect(panel).toHaveAttribute('data-tab', 'page')
  const draft = panel.getByTestId('ai-image-draft')
  await expect(draft).toHaveCount(1)
  const scale = await page.evaluate(() => devicePixelRatio)
  const shot = await inspect(draft.locator('img'), RED)
  expect(shot.width).toBe(Math.round(crop.width * scale))
  expect(shot.height).toBe(Math.round(crop.height * scale))
  expect(shot.hits).toBeGreaterThan(100)
  await panel.getByTestId('ai-input').fill('圈起來的是什麼？')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(panel.getByTestId('ai-turn').last()).toContainText('圈起來的是標題。')
  expect(seen).toHaveLength(1)
  expect(seen[0]!.find((p) => p.type === 'image_url')?.image_url?.url).toMatch(/^data:image\//)
  expect(seen[0]!.find((p) => p.type === 'text')?.text).toContain('圈起來的是什麼？')
  await panel.getByTestId('ai-close').click()

  // 存進筆記：框裡的字、第 4 頁
  // 面板關掉、閱讀區回到原來的寬度後，還在同一頁
  await expect(line).toBeInViewport()
  await expect(page.getByTestId('pdf-page-input')).toHaveValue('4')
  const again = await boxOf(line)
  await page.getByTestId('book-annotate').click()
  await page.getByTestId('book-tool-crop').click()
  await drag(page, [again.x - 30, again.y - 30], [again.x + again.width + 30, again.y + again.height + 30])
  await page.getByTestId('book-annotate-save').click()
  await expect(page.getByText('已建立讀書筆記〈Test PDF〉並存入截圖')).toBeVisible()
  await treeItem(page, 'Test PDF').click()
  await page.getByTestId('mode-source').click()
  expect(await editor(page).innerText()).toMatch(/!\[Test PDF · 第 4 頁\]\(blob:[0-9a-f]{64}\)\s+> Page 4 text of the test book\n>\n> — \[Test PDF · 第 4 頁\]\(book:[0-9a-f]{40}#i=3&f=0\.\d{3}\)/)
})

const GREEN: [number, number, number] = [0x21, 0xc4, 0x5e]

test('PDF：AI 面板的相機按鈕附上目前的畫面；沒有文字的頁面（掃描版）問 AI 會自動附上畫面，有文字的頁面不會', async () => {
  const { page } = s
  // 夠寬：AI 面板開著的時候閱讀區還看得到
  await s.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1280, 820))
  await setUpAi(page)
  await addAndOpen(page, { name: 'scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdfBytes({ pages: 8, noTextPages: [5, 6, 7, 8] })) })
  await expect(page.getByTestId('pdf-scroller')).toHaveAttribute('data-ready', 'true')
  await page.getByTestId('ai-button').click()
  const panel = page.getByTestId('ai-panel')
  await expect(panel).toHaveAttribute('data-tab', 'page')
  const input = panel.getByTestId('ai-input')
  let asked = 0
  const ask = async (q: string) => {
    await input.fill(q)
    await input.press('Enter')
    await expect.poll(() => seen.length).toBe(++asked)
    await expect(panel.getByTestId('ai-turn')).toHaveCount(asked * 2)
    await expect(panel.getByTestId('ai-turn').last()).toContainText('圈起來的是標題。')
  }
  const imageOf = (parts: Part[]) => parts.find((p) => p.type === 'image_url')?.image_url?.url

  // 有文字的頁面：只送文字
  await ask('這一頁在講什麼？')
  expect(seen).toHaveLength(1)
  expect(imageOf(seen[0]!)).toBeUndefined()

  // 相機按鈕：整個閱讀區變成一張圖放進輸入框
  const view = await boxOf(page.getByTestId('book-view'))
  expect(view.width).toBeGreaterThan(200)
  await panel.getByTestId('ai-view-capture').click()
  const draft = panel.getByTestId('ai-image-draft')
  await expect(draft).toHaveCount(1)
  const scale = await page.evaluate(() => devicePixelRatio)
  const shot = await inspect(draft.locator('img'), GREEN)
  expect(shot.width).toBe(Math.round(view.width * scale))
  expect(shot.height).toBe(Math.round(view.height * scale))
  await ask('圖裡有什麼？')
  expect(seen).toHaveLength(2)
  expect(imageOf(seen[1]!)).toMatch(/^data:image\//)
  await expect(draft).toHaveCount(0)

  // 沒有文字的頁面：沒按任何按鈕，送出時自動附上畫面（看得到那一頁的色塊）
  await page.getByTestId('pdf-page-input').fill('7')
  await page.getByTestId('pdf-page-input').press('Enter')
  await expect(page.locator('[data-testid="pdf-page"][data-page="7"]')).toBeInViewport()
  await expect(page.locator('[data-testid="pdf-page"][data-page="7"] > div')).toHaveAttribute('data-rendered', /./)
  await ask('這一頁畫了什麼？')
  expect(seen).toHaveLength(3)
  expect(imageOf(seen[2]!)).toMatch(/^data:image\//)
  const sent = panel.getByTestId('ai-turn-image').last()
  await expect(sent).toBeVisible()
  expect((await inspect(sent, GREEN)).hits).toBeGreaterThan(500)
})
