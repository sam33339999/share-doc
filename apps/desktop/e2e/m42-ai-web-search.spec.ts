import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'

// AI 對話的網路搜尋：設定「這台裝置 › AI › 網路搜尋」選引擎、儲存連線、測試；對話時模型呼叫 web_search 工具，
// App 用設定的引擎搜尋、把結果交回模型，畫面上列出搜尋了什麼和來源。
// 假的伺服器同時當生成模型（OpenAI／Anthropic 相容，第一輪要求搜尋、拿到結果後回答）和搜尋引擎（SearXNG、Tavily）。

type Msg = { role: string; content: unknown; tool_calls?: unknown[] }
interface Seen {
  path: string
  auth?: string
  apiKey?: string
  query?: string
  body: { tools?: unknown[]; tool_choice?: unknown; messages?: Msg[]; system?: string; query?: string; max_results?: number }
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

const RESULTS = [
  { title: '中央氣象署 台北', url: 'https://www.cwa.gov.tw/taipei', content: '台北今天晴，最高 25 度。' },
  { title: '天氣預報', url: 'https://weather.example.com/tpe', content: '週末有雨。' },
]

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const raw = await read(req)
    const u = new URL(req.url ?? '/', 'http://x')
    const body = (raw ? JSON.parse(raw) : {}) as Seen['body']
    seen.push({ path: u.pathname, auth: req.headers.authorization, apiKey: req.headers['x-api-key'] as string | undefined, query: u.searchParams.get('q') ?? undefined, body })
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v))

    // 搜尋引擎：SearXNG（GET，不用 key）、Tavily（POST，Bearer）
    if (u.pathname === '/sx/search') return json(200, { query: u.searchParams.get('q'), results: RESULTS })
    if (u.pathname === '/search') {
      if (req.headers.authorization !== 'Bearer tvly-good') return json(401, { detail: { error: 'Unauthorized' } })
      return json(200, { query: body.query, results: RESULTS.map((r) => ({ ...r, score: 0.9 })) })
    }

    if (req.headers.authorization !== 'Bearer sk-good' && req.headers['x-api-key'] !== 'sk-good') return json(401, { error: { message: 'invalid api key' } })
    const anthropic = u.pathname === '/v1/messages'
    if (!anthropic && u.pathname !== '/v1/chat/completions') return json(404, {})
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const messages = body.messages ?? []
    const last = messages.at(-1)
    const gotResults = anthropic ? Array.isArray(last?.content) && (last.content as { type?: string }[]).some((b) => b.type === 'tool_result') : last?.role === 'tool'
    const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
    if (body.tools?.length && !gotResults) {
      // 第一輪：先說一句，再要求搜尋
      if (anthropic) {
        res.write(ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
        res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '我查一下。' } }))
        res.write(ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'web_search', input: {} } }))
        res.write(ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":' } }))
        res.write(ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"台北 天氣"}' } }))
        res.write(ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }))
        return res.end(ev({ type: 'message_stop' }))
      }
      res.write(ev({ choices: [{ delta: { content: '我查一下。' } }] }))
      res.write(ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"query":' } }] } }] }))
      res.write(ev({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"台北 天氣"}' } }] } }] }))
      res.write(ev({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }))
      return res.end('data: [DONE]\n\n')
    }
    const text = gotResults ? '台北今天**晴**（[中央氣象署](https://www.cwa.gov.tw/taipei)）。' : '沒有搜尋。'
    if (anthropic) {
      res.write(ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }))
      return res.end(ev({ type: 'message_stop' }))
    }
    res.write(ev({ choices: [{ delta: { content: text } }] }))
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

async function openAi(page: Page, tab: 'generative' | 'webSearch') {
  const settings = page.getByTestId('settings-dialog')
  if (!(await settings.isVisible())) await page.getByTestId('open-settings').click()
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId(`settings-tab-${tab}`).click()
  return settings
}

async function setUpGenerative(page: Page, protocol: 'openai' | 'anthropic') {
  const panel = (await openAi(page, 'generative')).getByTestId('ai-generative')
  if (protocol === 'anthropic') await panel.getByTestId('ai-protocol-anthropic').click()
  await panel.getByTestId('ai-generative-base-url').fill(protocol === 'openai' ? `${base}/v1` : base)
  await panel.getByTestId('ai-generative-key').fill('sk-good')
  await panel.getByTestId('ai-generative-key-save').click()
  await expect(panel.getByTestId('ai-generative-key-status')).toHaveAttribute('data-saved', 'true')
  await panel.getByTestId('ai-generative-model').fill('test-model')
}

const lastTurn = (scope: ReturnType<Page['getByTestId']>) => scope.getByTestId('ai-turn').last()

test('網路搜尋（SearXNG、OpenAI 相容）：設定、測試；模型呼叫 web_search，畫面列出來源；關掉就不送工具', async () => {
  const { page } = s
  await setUpGenerative(page, 'openai')
  const settings = await openAi(page, 'webSearch')
  const panel = settings.getByTestId('ai-search-settings')
  await panel.getByTestId('ai-search-engine-searxng').click()
  await panel.getByTestId('ai-search-base-url').fill(`${base}/sx`)
  // SearXNG 不用 key：只儲存連線
  await panel.getByTestId('ai-search-searxng-key-save').click()
  await expect(panel.getByTestId('ai-search-searxng-key-status')).toHaveAttribute('data-state', 'ready')
  await panel.getByTestId('ai-search-max-results').fill('3')
  await panel.getByTestId('ai-search-searxng-test').click()
  await expect(panel.getByTestId('ai-search-searxng-test-result')).toHaveAttribute('data-ok', 'true')
  await expect(panel.getByTestId('ai-search-searxng-test-result')).toContainText('中央氣象署 台北')
  expect(seen.at(-1)).toMatchObject({ path: '/sx/search', query: 'share-doc collaborative notes' })
  await panel.getByTestId('ai-search-enabled').click()
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()

  await page.getByTestId('ai-button').click()
  const ai = page.getByTestId('ai-panel')
  await expect(ai.getByTestId('ai-web-search')).toHaveAttribute('data-ready', 'true')
  await expect(ai.getByTestId('ai-web-search')).toContainText('SearXNG')
  seen.length = 0
  await ai.getByTestId('ai-input').fill('台北今天天氣？')
  await ai.getByTestId('ai-input').press('Enter')
  const answer = lastTurn(ai)
  await expect(answer).toHaveAttribute('data-status', 'done')
  await expect(answer).toContainText('我查一下。')
  await expect(answer.locator('strong')).toHaveText('晴')
  const search = answer.getByTestId('ai-search')
  await expect(search).toHaveAttribute('data-status', 'done')
  await expect(search).toHaveAttribute('data-count', '2')
  await expect(search).toContainText('台北 天氣')
  await search.locator('summary').click()
  await expect(search.getByTestId('ai-search-results').locator('a').first()).toHaveAttribute('href', 'https://www.cwa.gov.tw/taipei')
  // 回答裡的連結點得開（交給系統瀏覽器；這裡攔下 window.open 看有沒有呼叫）
  await page.evaluate(() => {
    const w = window as unknown as { __opened: string[] }
    w.__opened = []
    window.open = (url) => (w.__opened.push(String(url)), null)
  })
  await answer.locator('.sd-ai-answer a', { hasText: '中央氣象署' }).click()
  expect(await page.evaluate(() => (window as unknown as { __opened: string[] }).__opened)).toEqual(['https://www.cwa.gov.tw/taipei'])

  // 請求：第一輪帶 tools、系統提示說明可以搜尋；接著搜尋；第二輪帶著工具的結果
  expect(seen.map((x) => x.path)).toEqual(['/v1/chat/completions', '/sx/search', '/v1/chat/completions'])
  expect(seen[0]!.body.tools).toEqual([expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'web_search' }) })])
  expect(String(seen[0]!.body.messages![0]!.content)).toContain('web_search')
  expect(seen[1]!.query).toBe('台北 天氣')
  const second = seen[2]!.body.messages!
  expect(second.at(-2)).toMatchObject({ role: 'assistant', tool_calls: [expect.objectContaining({ id: 'call_1' })] })
  expect(second.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call_1' })
  expect(String(second.at(-1)!.content)).toContain('URL: https://www.cwa.gov.tw/taipei')

  // 重開 App 之後來源還在（存在這台裝置的對話裡）
  await page.reload()
  await expect(page.getByTestId('ai-panel').getByTestId('ai-search')).toHaveAttribute('data-count', '2')

  // 關掉網路搜尋：不送工具，系統提示也不提
  await (await openAi(page, 'webSearch')).getByTestId('ai-search-enabled').click()
  await page.keyboard.press('Escape')
  seen.length = 0
  const ai2 = page.getByTestId('ai-panel')
  await expect(ai2.getByTestId('ai-web-search')).toHaveCount(0)
  await ai2.getByTestId('ai-input').fill('再問一次')
  await ai2.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(ai2)).toContainText('沒有搜尋。')
  expect(seen).toHaveLength(1)
  expect(seen[0]!.body.tools).toBeUndefined()
})

test('網路搜尋（Tavily、Anthropic 相容）：key 由 main 放進去；換引擎各自記住 key；沒設定好時提示', async () => {
  const { page } = s
  await setUpGenerative(page, 'anthropic')
  const settings = await openAi(page, 'webSearch')
  const panel = settings.getByTestId('ai-search-settings')
  await panel.getByTestId('ai-search-enabled').click()
  await panel.getByTestId('ai-search-engine-tavily').click()
  await panel.getByTestId('ai-search-base-url').fill(base)
  await page.keyboard.press('Escape')

  // 開了但還沒儲存連線：對話下面提示沒設定好，問問題時不送工具
  await page.getByTestId('ai-button').click()
  const ai = page.getByTestId('ai-panel')
  await expect(ai.getByTestId('ai-web-search')).toHaveAttribute('data-ready', 'false')
  await ai.getByTestId('ai-web-search').click()
  await expect(settings.getByTestId('ai-search-settings')).toBeVisible()

  await panel.getByTestId('ai-search-tavily-key').fill('tvly-good')
  await panel.getByTestId('ai-search-tavily-key-save').click()
  await expect(panel.getByTestId('ai-search-tavily-key-status')).toHaveAttribute('data-saved', 'true')
  // 換到 Exa 再換回來：Tavily 的 key 還在
  await panel.getByTestId('ai-search-engine-exa').click()
  await expect(panel.getByTestId('ai-search-base-url')).toHaveValue('https://api.exa.ai')
  await panel.getByTestId('ai-search-engine-tavily').click()
  await expect(panel.getByTestId('ai-search-base-url')).toHaveValue(base)
  await expect(panel.getByTestId('ai-search-tavily-key-status')).toHaveAttribute('data-saved', 'true')
  await page.keyboard.press('Escape')

  await expect(ai.getByTestId('ai-web-search')).toHaveAttribute('data-ready', 'true')
  seen.length = 0
  await ai.getByTestId('ai-input').fill('台北今天天氣？')
  await ai.getByTestId('ai-input').press('Enter')
  const answer = lastTurn(ai)
  await expect(answer).toHaveAttribute('data-status', 'done')
  await expect(answer.getByTestId('ai-search')).toHaveAttribute('data-count', '2')
  await expect(answer).toContainText('中央氣象署')

  expect(seen.map((x) => x.path)).toEqual(['/v1/messages', '/search', '/v1/messages'])
  expect(seen[0]!.body.tools).toEqual([expect.objectContaining({ name: 'web_search', input_schema: expect.any(Object) })])
  expect(seen[0]!.body.system).toContain('web_search')
  expect(seen[1]).toMatchObject({ auth: 'Bearer tvly-good', body: { query: '台北 天氣', max_results: 5 } })
  const msgs = seen[2]!.body.messages!
  expect(msgs.at(-2)).toMatchObject({ role: 'assistant', content: [{ type: 'text', text: '我查一下。' }, { type: 'tool_use', id: 'toolu_1', name: 'web_search', input: { query: '台北 天氣' } }] })
  expect(msgs.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] })
})
