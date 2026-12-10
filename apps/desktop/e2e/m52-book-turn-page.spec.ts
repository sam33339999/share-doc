import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { epubBytes } from '../../../packages/media/test/epub-fixture'
import { pdfBytes } from '../../../packages/media/test/pdf-fixture'
import { cleanup, launch, type Launched } from './fixtures'

// AI 翻書：書開著時對話帶 turn_page 工具，模型可以翻到下一章（頁）、跳到第幾頁；閱讀器跟著動，
// 工具的結果是翻過去之後那裡的文字，回答上面列出翻到哪。
// 假的伺服器（OpenAI 相容）：問題裡有「下一」就翻下一章（頁），有「第 N」就跳到 N，拿到結果後回答。

type Msg = { role: string; content: unknown }
interface Seen {
  tools: string[]
  messages: Msg[]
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
    const body = JSON.parse((await read(req)) || '{}') as { tools?: { function: { name: string } }[]; messages?: Msg[] }
    const messages = body.messages ?? []
    seen.push({ tools: (body.tools ?? []).map((t) => t.function.name), messages })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
    const last = messages.at(-1)
    const question = String(messages.findLast((m) => m.role === 'user')?.content ?? '')
    if (body.tools?.some((t) => t.function.name === 'turn_page') && last?.role !== 'tool') {
      const n = /第 (\d+)/.exec(question)?.[1]
      const args = n ? { number: Number(n) } : { direction: 'next' }
      res.write(ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'turn_page', arguments: JSON.stringify(args) } }] } }] }))
      res.write(ev({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }))
      return res.end('data: [DONE]\n\n')
    }
    res.write(ev({ choices: [{ delta: { content: last?.role === 'tool' ? '翻好了。' : '沒有翻頁。' } }] }))
    res.end('data: [DONE]\n\n')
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

async function ask(page: Page, text: string) {
  const panel = page.getByTestId('ai-panel')
  if (!(await panel.isVisible())) await page.getByTestId('ai-button').click()
  await expect(panel).toHaveAttribute('data-tab', 'page')
  await panel.getByTestId('ai-input').fill(text)
  await panel.getByTestId('ai-input').press('Enter')
  const answer = panel.getByTestId('ai-turn').last()
  await expect(answer).toHaveAttribute('data-status', 'done')
  return answer
}

const toolResult = (x: Seen) => String(x.messages.at(-1)?.content ?? '')

test('EPUB：請 AI 翻到下一章，閱讀器換章，模型拿到那一章的文字；跳到指定的章', async () => {
  const { page } = s
  await setUpAi(page)
  await addAndOpen(page, { name: '測試.epub', mimeType: 'application/epub+zip', buffer: Buffer.from(epubBytes()) })
  const frame = page.getByTestId('book-frame')
  await expect(frame).toHaveAttribute('data-ready', '0')

  const answer = await ask(page, '翻到下一章，告訴我在講什麼')
  await expect(answer).toContainText('翻好了。')
  // 閱讀器真的換到第二章
  await expect(frame).toHaveAttribute('data-ready', '1')
  const turn = answer.getByTestId('ai-page-turn')
  await expect(turn).toHaveCount(1)
  await expect(turn).toHaveAttribute('data-status', 'done')
  await expect(turn).toContainText('第二章　中間')
  // 請求：帶 turn_page 工具，系統提示說明可以翻、現在在第幾章、有目錄；工具的結果是第二章的文字
  expect(seen).toHaveLength(2)
  expect(seen[0]!.tools).toEqual(['turn_page'])
  const system = String(seen[0]!.messages[0]!.content)
  expect(system).toContain('turn_page')
  expect(system).toContain('the user is on chapter 1')
  // 目錄壓成一行一項（全形空白變成一般空白）
  expect(system).toContain('- 2: 第二章 中間')
  expect(toolResult(seen[1]!)).toContain('Now on chapter 2 of')
  expect(toolResult(seen[1]!)).toContain('第二章的內容')

  // 跳回第 1 章
  const back = await ask(page, '回到第 1 章')
  await expect(frame).toHaveAttribute('data-ready', '0')
  await expect(back.getByTestId('ai-page-turn')).toContainText('第一章　開始')
  // 這一輪的系統提示：送出時使用者在第二章，附的是第二章
  expect(String(seen[2]!.messages[0]!.content)).toContain('the user is on chapter 2')
  expect(toolResult(seen[3]!)).toContain('Now on chapter 1 of')

  // 重開 App：翻到哪的紀錄還在
  await page.reload()
  await expect(page.getByTestId('ai-panel').getByTestId('ai-page-turn').first()).toContainText('第二章　中間')
})

test('PDF：請 AI 跳到第 9 頁、再翻下一頁，閱讀器捲過去；超出範圍時模型拿到錯誤，書不動', async () => {
  const { page } = s
  await setUpAi(page)
  await addAndOpen(page, { name: 'book.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdfBytes({ pages: 12 })) })
  await expect(page.getByTestId('pdf-scroller')).toHaveAttribute('data-ready', 'true')
  const pageInput = page.getByTestId('pdf-page-input')
  await expect(pageInput).toHaveValue('1')

  const answer = await ask(page, '跳到第 9 頁')
  await expect(pageInput).toHaveValue('9')
  await expect(answer.getByTestId('ai-page-turn')).toContainText('第 9 頁')
  expect(seen[0]!.tools).toEqual(['turn_page'])
  expect(String(seen[0]!.messages[0]!.content)).toContain('The book has 12 pages; the user is on page 1.')
  expect(toolResult(seen[1]!)).toContain('Now on page 9 of 12')
  expect(toolResult(seen[1]!)).toContain('Page 9 text of the test book')

  const next = await ask(page, '下一頁')
  await expect(pageInput).toHaveValue('10')
  await expect(next.getByTestId('ai-page-turn')).toContainText('第 10 頁')
  expect(toolResult(seen[3]!)).toContain('Page 10 text of the test book')

  // 沒有第 99 頁：工具回錯誤，書留在原地
  const none = await ask(page, '跳到第 99 頁')
  await expect(none.getByTestId('ai-page-turn')).toHaveAttribute('data-status', 'error')
  await expect(pageInput).toHaveValue('10')
  expect(toolResult(seen[5]!)).toContain('the book has pages 1–12')
})
