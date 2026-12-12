import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type FrameLocator, type Locator, type Page } from '@playwright/test'
import { epubBytes } from '../../../packages/media/test/epub-fixture'
import { pdfBytes } from '../../../packages/media/test/pdf-fixture'
import { cleanup, launch, type Launched } from './fixtures'
import { editor, treeItem } from './helpers'

// 邊讀邊問、邊讀邊記：在閱讀器裡選取文字 →「問 AI」（選取的文字放進輸入框，送出時附上正在讀的那一章／那幾頁）
// 或「摘錄到筆記」（寫進這本書的讀書筆記，附上連回書裡那個位置的連結）。模型用假的 OpenAI 相容伺服器。

interface Seen {
  system: string
  user: string
}
let server: Server
let base = ''
const seen: Seen[] = []

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => resolve(b))
  })

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = JSON.parse((await read(req)) || '{}') as { stream?: boolean; messages?: { role: string; content: unknown }[] }
    const text = (role: string) => {
      const m = body.messages?.findLast((x) => x.role === role)?.content
      return typeof m === 'string' ? m : JSON.stringify(m ?? '')
    }
    seen.push({ system: text('system'), user: text('user') })
    // 不是串流的請求（用 AI 出卡片）：回兩張卡片
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '這本書的主角 :: 測試員\n故事發生在{{實驗室}}' } }] }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: '這一段在講開頭。' } }] })}\n\ndata: [DONE]\n\n`)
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

/** 用滑鼠從這個元素的左邊拖到右邊（選取它的文字）。PDF 換了寬度會重畫頁面，重畫時選取會不見，所以沒選到就再拖一次。 */
async function dragAcross(page: Page, el: Locator) {
  await expect(async () => {
    const box = (await el.boundingBox())!
    await page.mouse.move(box.x + 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 6 })
    await page.mouse.up()
    await expect(page.getByTestId('book-selection-bar')).toBeVisible({ timeout: 1000 })
  }).toPass({ timeout: 15000 })
}

/**
 * 選取這個元素的文字：點開頭、Shift+點結尾。
 * EPUB 的章節在不能跑腳本的 iframe 裡，Playwright 按著滑鼠移動時要在每個 frame 裡跑腳本偵測拖放，會卡住，所以不用拖的。
 */
async function selectAcross(el: Locator) {
  const box = (await el.boundingBox())!
  await el.click({ position: { x: 2, y: box.height / 2 } })
  await el.click({ position: { x: box.width - 2, y: box.height / 2 }, modifiers: ['Shift'] })
}

const epub = () => ({ name: '測試.epub', mimeType: 'application/epub+zip', buffer: Buffer.from(epubBytes()) })
const frameOf = async (page: Page, index: number): Promise<FrameLocator> => {
  await expect(page.getByTestId('book-frame')).toHaveAttribute('data-ready', String(index))
  return page.frameLocator('[data-testid="book-frame"]')
}

test('EPUB：選取文字問 AI，問題帶著選取的那段，模型拿到正在讀的那一章', async () => {
  const { page } = s
  await setUpAi(page)
  await addAndOpen(page, epub())
  const doc = await frameOf(page, 0)

  await selectAcross(doc.locator('#first'))
  const bar = page.getByTestId('book-selection-bar')
  await expect(bar).toBeVisible()
  await bar.getByTestId('book-ask').click()
  await expect(bar).toBeHidden()

  // 側邊面板打開在「頁面」分頁，這本書就是目前的頁面；選取的文字用引用的格式放進輸入框，等使用者打問題
  const panel = page.getByTestId('ai-panel')
  await expect(panel).toHaveAttribute('data-tab', 'page')
  await expect(panel.getByTestId('ai-context')).toContainText('測試之書')
  const input = panel.getByTestId('ai-input')
  await expect(input).toHaveValue('> 第一章的內容。錨點後面的字還在。\n\n')
  await expect(input).toBeFocused()
  await page.keyboard.type('這段在講什麼？')
  await page.keyboard.press('Enter')
  await expect(panel.getByTestId('ai-turn').last()).toContainText('這一段在講開頭。')

  expect(seen).toHaveLength(1)
  expect(seen[0]!.user).toContain('> 第一章的內容。錨點後面的字還在。')
  expect(seen[0]!.user).toContain('這段在講什麼？')
  // 系統提示：是書、是哪一章、那一章的文字（別章的不附）
  expect(seen[0]!.system).toContain('book in the built-in reader')
  expect(seen[0]!.system).toContain('測試之書 — 第一章　開始')
  expect(seen[0]!.system).toContain('第 80 段，湊長度用的文字。')
  expect(seen[0]!.system).not.toContain('第二章的內容')

  // 換到第二章再問：附的是第二章
  await page.getByTestId('book-next').click()
  await frameOf(page, 1)
  await input.fill('這一章呢？')
  await input.press('Enter')
  await expect.poll(() => seen.length).toBe(2)
  expect(seen[1]!.system).toContain('測試之書 — 第二章　中間')
  expect(seen[1]!.system).toContain('第二章的內容')

  // 回書架（沒有書開著）：「頁面」分頁沒有頁面可以問
  await page.getByTestId('book-back').click()
  await expect(panel.getByTestId('ai-page-off')).toBeVisible()
})

test('EPUB：摘錄到讀書筆記（第一次自動建一篇），筆記裡的連結點了回到書裡那個位置', async () => {
  const { page } = s
  await addAndOpen(page, epub())
  await page.getByTestId('book-toc').click()
  await page.getByTestId('book-toc-item').nth(2).click()
  let doc = await frameOf(page, 1)
  await expect(doc.locator('#part')).toBeInViewport()

  await selectAcross(doc.locator('#part'))
  await page.getByTestId('book-selection-bar').getByTestId('book-excerpt').click()
  await expect(page.getByText('已建立讀書筆記〈測試之書〉並摘錄')).toBeVisible()
  await expect(treeItem(page, '測試之書')).toBeVisible()

  // 再摘一段：接在同一篇後面
  await page.getByTestId('book-next').click()
  doc = await frameOf(page, 2)
  await selectAcross(doc.locator('p').first())
  await page.getByTestId('book-selection-bar').getByTestId('book-excerpt').click()
  await expect(page.getByText('已摘錄到〈測試之書〉')).toBeVisible()
  await expect(treeItem(page, '測試之書')).toHaveCount(1)

  // 打開筆記：兩段引文，各附一個連回書裡的連結
  await treeItem(page, '測試之書').click()
  await page.getByTestId('mode-source').click()
  const body = await editor(page).innerText()
  expect(body).toContain('> 第二章的小節')
  expect(body).toMatch(/> — \[測試之書 · 第二章　中間\]\(book:[0-9a-f]{40}#i=1&f=0\.\d{3}\)/)
  expect(body).toContain('> 第三章的內容。')
  expect(body).toMatch(/\[測試之書 · 第三章　結尾\]\(book:[0-9a-f]{40}#i=2&f=0\.\d{3}\)/)
  // 連結不能被當成 blob（不是 64 個十六進位字元）
  expect(body).not.toMatch(/[0-9a-f]{64}/)

  // 預覽模式點第一個連結：打開那本書、第二章、小節在畫面上
  await page.getByTestId('mode-preview').click()
  await page.getByRole('link', { name: '測試之書 · 第二章　中間' }).click()
  await expect(page.getByTestId('book-reader')).toBeVisible()
  doc = await frameOf(page, 1)
  await expect(doc.locator('#part')).toBeInViewport()

  // 上一頁回到筆記，混合模式也點得動
  await page.goBack()
  await expect(page.getByTestId('note-title')).toHaveValue('測試之書')
  await page.getByTestId('mode-hybrid').click()
  await editor(page).getByText('測試之書 · 第三章　結尾').click({ modifiers: ['ControlOrMeta'] })
  doc = await frameOf(page, 2)
  await expect(doc.locator('h1')).toHaveText('結尾')
})

test('EPUB：選取文字用 AI 出卡片，確定後加到讀書筆記，複習頁找得到', async () => {
  const { page } = s
  await setUpAi(page)
  await addAndOpen(page, epub())
  await page.getByTestId('book-toc').click()
  await page.getByTestId('book-toc-item').nth(2).click()
  const doc = await frameOf(page, 1)
  await expect(doc.locator('#part')).toBeInViewport()
  await selectAcross(doc.locator('#part'))
  await page.getByTestId('book-selection-bar').getByTestId('book-cards').click()
  const dlg = page.getByTestId('cards-dialog')
  await expect(dlg.getByTestId('cards-input')).toHaveCount(2)
  // 送出去的是選取的那段，當成資料
  expect(seen.at(-1)!.user).toContain('<material>')
  await dlg.getByTestId('cards-save').click()
  await expect(page.getByText('加了 2 張卡片到「測試之書」的讀書筆記')).toBeVisible()
  await expect(treeItem(page, '測試之書')).toBeVisible()
  await page.getByTestId('open-review').click()
  await expect(page.getByTestId('review-kinds')).toHaveText('問答 1 · 挖空 1 · 摘錄 0')
})

test('PDF：選取文字問 AI（附這一頁和前後幾頁）、摘錄附頁碼，連結回到那一頁', async () => {
  const { page } = s
  // 視窗小到 AI 面板打開時閱讀區被擠到沒有寬度：位置不能因此跑掉（macOS、Windows 的 CI 螢幕小，曾經回到第 1 頁）
  // 800：再窄（768 以下）就是手機版面，AI 面板蓋滿畫面、側欄變抽屜，不是這裡要測的情況
  await s.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(800, 640))
  await setUpAi(page)
  await addAndOpen(page, { name: 'book.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdfBytes({ pages: 12 })) })
  await expect(page.getByTestId('pdf-scroller')).toHaveAttribute('data-ready', 'true')
  await page.getByTestId('pdf-page-input').fill('6')
  await page.getByTestId('pdf-page-input').press('Enter')
  const line = page.locator('[data-testid="pdf-page"][data-page="6"] .textLayer span').first()
  await expect(line).toHaveText('Page 6 text of the test book')

  await dragAcross(page, line)
  const bar = page.getByTestId('book-selection-bar')
  await bar.getByTestId('book-ask').click()
  const panel = page.getByTestId('ai-panel')
  await expect(panel.getByTestId('ai-input')).toHaveValue('> Page 6 text of the test book\n\n')
  await page.keyboard.type('explain')
  await page.keyboard.press('Enter')
  await expect(panel.getByTestId('ai-turn').last()).toContainText('這一段在講開頭。')
  expect(seen[0]!.system).toContain('Test PDF — 第 5–8 頁')
  expect(seen[0]!.system).toContain('[Page 6 (the page the user is on)]\nPage 6 text of the test book')
  expect(seen[0]!.system).toContain('[Page 5]\nPage 5 text of the test book')
  expect(seen[0]!.system).toContain('[Page 8]')
  expect(seen[0]!.system).not.toContain('[Page 9]')
  await panel.getByTestId('ai-close').click()

  await dragAcross(page, line)
  await bar.getByTestId('book-excerpt').click()
  await expect(page.getByText('已建立讀書筆記〈Test PDF〉並摘錄')).toBeVisible()
  await treeItem(page, 'Test PDF').click()
  await page.getByTestId('mode-source').click()
  expect(await editor(page).innerText()).toMatch(/> Page 6 text of the test book\n>\n> — \[Test PDF · 第 6 頁\]\(book:[0-9a-f]{40}#i=5&f=0\.\d{3}\)/)
  await page.getByTestId('mode-preview').click()
  await page.getByRole('link', { name: 'Test PDF · 第 6 頁' }).click()
  await expect(page.getByTestId('pdf-scroller')).toHaveAttribute('data-ready', 'true')
  await expect(page.getByTestId('pdf-page-input')).toHaveValue('6')
  await expect(page.locator('[data-testid="pdf-page"][data-page="6"] .textLayer span').first()).toBeInViewport()
})
