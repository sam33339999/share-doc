import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor } from './helpers'

// 「尋找與問答」頁：打字列出符合的頁面；設定了 AI 之後按 Enter，模型在工作區裡搜尋、讀頁面再回答，回答裡的 [[連結]] 點了打開那一頁。
// 用假的 OpenAI 相容伺服器：第一次回一個 search_workspace 的工具呼叫，拿到結果後回答案。

interface Body {
  tools?: { function: { name: string } }[]
  messages: { role: string; content: string }[]
}

let server: Server
let base = ''
const seen: Body[] = []

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => resolve(b))
  })

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = JSON.parse((await read(req)) || '{}') as Body
    seen.push(body)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta: unknown) => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`)
    if (body.messages.at(-1)?.role !== 'tool') send({ tool_calls: [{ index: 0, id: 'call1', function: { name: 'search_workspace', arguments: JSON.stringify({ query: '核銷' }) } }] })
    else send({ content: '月底前要送出，見 [[費用核銷流程]]。' })
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => server.close())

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
  const settings = page.getByTestId('settings-dialog')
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

test('尋找與問答：打字列出結果；設定 AI 後直接回答，回答裡的連結打開那一頁', async () => {
  const { page } = s
  await createNote(page, '費用核銷流程', '報帳要附發票，月底前送出。')
  await createNote(page, '員工旅遊', '今年去宜蘭，費用由公司出。')

  // 從側欄打開；一整句話也找得到，最相關的排最前面
  await page.getByTestId('open-find').click()
  const find = page.getByTestId('find-page')
  const input = find.getByTestId('find-input')
  await expect(input).toBeFocused()
  await input.fill('報帳的發票什麼時候要送出')
  const hits = find.getByTestId('search-hit')
  await expect(hits.first()).toContainText('費用核銷流程')

  // 還沒設定 AI：說明怎麼開，Enter 打開第一筆
  await expect(find.getByTestId('find-ask')).toHaveCount(0)
  await input.press('Enter')
  await expect(editor(page)).toContainText('報帳要附發票')

  // 回來時打的字還在；從說明打開 AI 設定
  await page.getByTestId('open-find').click()
  await expect(input).toHaveValue('報帳的發票什麼時候要送出')
  await find.getByTestId('find-open-settings').click()
  await setUpAi(page)

  // 問：先用問題搜一次，模型再換關鍵字搜，然後回答
  await input.fill('報帳什麼時候要送？')
  await find.getByTestId('find-ask').click()
  const answer = find.getByTestId('find-answer')
  await expect(answer).toHaveAttribute('data-status', 'done')
  await expect(answer.getByTestId('find-question')).toHaveText('報帳什麼時候要送？')
  const steps = answer.getByTestId('find-step')
  await expect(steps).toHaveCount(2)
  await expect(steps.nth(0)).toContainText('搜尋「報帳什麼時候要送？」')
  await expect(steps.nth(1)).toContainText('搜尋「核銷」：1 筆')
  await expect(answer).toContainText('月底前要送出')
  // 模型看到的：問題、搜尋結果、第一筆的內容；工具的結果有那一頁的連結
  const first = seen[0]!.messages.find((m) => m.role === 'user')!.content
  expect(first).toContain('報帳什麼時候要送？')
  expect(first).toContain('[[費用核銷流程]]')
  expect(first).toContain('報帳要附發票，月底前送出。')
  expect(seen[0]!.tools!.map((t) => t.function.name)).toEqual(['search_workspace', 'read_workspace_page'])
  expect(seen[1]!.messages.at(-1)!.content).toContain('[[費用核銷流程]]')

  // 回答裡的連結：打開那一頁
  await answer.locator('.sd-ai-answer a, .sd-ai-answer [data-wikilink]').filter({ hasText: '費用核銷流程' }).first().click()
  await expect(page.getByTestId('note-title')).toHaveValue('費用核銷流程')

  // 回到這一頁：問題和回答還在
  await page.getByTestId('open-find').click()
  await expect(answer).toContainText('月底前要送出')
})

test('尋找視窗可以轉到尋找與問答頁（帶著打的字）；指令面板也打得開', async () => {
  const { page } = s
  await createNote(page, '週會', '這週討論了向量資料庫的選型')
  await page.keyboard.press('Control+Shift+F')
  await page.getByTestId('search-input').fill('向量')
  await page.getByTestId('search-open-find').click()
  await expect(page.getByTestId('search-dialog')).toBeHidden()
  const find = page.getByTestId('find-page')
  await expect(find.getByTestId('find-input')).toHaveValue('向量')
  await expect(find.getByTestId('search-hit')).toHaveCount(1)

  await page.getByTestId('search-hit').click()
  await expect(page.getByTestId('note-title')).toHaveValue('週會')
  await page.keyboard.press('Control+K')
  await page.getByTestId('palette-input').fill('尋找與問答')
  await page.keyboard.press('Enter')
  await expect(find).toBeVisible()

  // 連按兩次 Ctrl+Shift+F：第一次是尋找視窗，再按一次轉到這一頁（帶著打的字）；快捷鍵總覽列得出來
  await page.getByTestId('search-hit').click()
  await expect(find).toBeHidden()
  await page.keyboard.press('Control+Shift+F')
  await page.getByTestId('search-input').fill('選型')
  await page.keyboard.press('Control+Shift+F')
  await expect(page.getByTestId('search-dialog')).toBeHidden()
  await expect(find.getByTestId('find-input')).toHaveValue('選型')
  await find.getByTestId('find-input').blur()
  await page.keyboard.press('?')
  await expect(page.getByRole('dialog')).toContainText('尋找與問答（連按兩次）')
})
