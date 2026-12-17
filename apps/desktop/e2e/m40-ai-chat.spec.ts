import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, treeItem } from './helpers'

// AI 對話：側邊面板（跟著目前打開的筆記、HTML 頁面、資料庫）和懸浮視窗（快速切換再按一次）。
// 用假的 OpenAI／Anthropic 相容伺服器回 SSE：回答要一段一段出現（串流），key 從 main process 送出。

interface Seen {
  path: string
  auth?: string
  apiKey?: string
  body: { model: string; stream?: boolean; system?: string; max_tokens?: number; tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] }
}

let server: Server
let base = ''
const seen: Seen[] = []
/** 下一個回答：要送的每一段，和送完第一段之後要不要停住（等測試放行，或一直不放）。 */
let reply: { parts: string[]; hold?: Promise<void>; call?: { name: string; args: unknown } } = { parts: ['OK'] }
/** 伺服器不接受工具（帶了 tools 就回 400）。 */
let rejectTools = false
/** 目前停住的回應（測試結束時關掉，伺服器才關得起來）。 */
const open = new Set<ServerResponse>()

const read = (req: IncomingMessage) =>
  new Promise<string>((resolve) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => resolve(b))
  })

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const raw = await read(req)
    const path = (req.url ?? '').split('?')[0]!
    if (req.headers.authorization !== 'Bearer sk-good' && req.headers['x-api-key'] !== 'sk-good') {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'invalid api key' } }))
      return
    }
    const body = JSON.parse(raw || '{}') as Seen['body']
    seen.push({ path, auth: req.headers.authorization, apiKey: req.headers['x-api-key'] as string | undefined, body })
    const anthropic = path === '/v1/messages'
    if (!anthropic && path !== '/v1/chat/completions') {
      res.writeHead(404).end('{}')
      return
    }
    if (rejectTools && body.tools) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'tools are not supported' } }))
      return
    }
    const { parts, hold, call } = reply
    // 要模型呼叫工具：帶了工具、而且還沒拿到工具的結果時，先回一個工具呼叫（OpenAI 相容）
    if (call && body.tools && body.messages.at(-1)?.role !== 'tool') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call1', function: { name: call.name, arguments: JSON.stringify(call.args) } }] } }] })}\n\ndata: [DONE]\n\n`)
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    open.add(res)
    res.on('close', () => open.delete(res))
    const chunk = (text: string) =>
      anthropic
        ? `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`
        : `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
    for (const [i, p] of parts.entries()) {
      if (i === 1 && hold) await hold
      if (res.destroyed) return
      res.write(chunk(p))
    }
    res.end(anthropic ? 'event: message_stop\ndata: {"type":"message_stop"}\n\n' : 'data: [DONE]\n\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => {
  for (const r of open) r.destroy()
  server.close()
})

let s: Launched
test.beforeEach(async () => {
  s = await launch()
  seen.length = 0
  reply = { parts: ['OK'] }
  rejectTools = false
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function setUp(page: Page, protocol: 'openai' | 'anthropic' = 'openai') {
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId('settings-tab-generative').click()
  const panel = settings.getByTestId('ai-generative')
  if (protocol === 'anthropic') await panel.getByTestId('ai-protocol-anthropic').click()
  await panel.getByTestId('ai-generative-base-url').fill(protocol === 'openai' ? `${base}/v1` : base)
  await panel.getByTestId('ai-generative-key').fill('sk-good')
  await panel.getByTestId('ai-generative-key-save').click()
  await expect(panel.getByTestId('ai-generative-key-status')).toHaveAttribute('data-saved', 'true')
  await panel.getByTestId('ai-generative-model').fill('test-model')
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
}

const lastTurn = (scope: ReturnType<Page['getByTestId']>) => scope.getByTestId('ai-turn').last()

test('側邊 AI 面板：還沒設定時帶去設定；回答串流出現；附上筆記內容和對話歷史；停止；插入到筆記', async () => {
  const { page } = s
  await createNote(page, '週會', '這週決定把上市日期延到三月。')
  await page.getByTestId('ai-button').click()
  const panel = page.getByTestId('ai-panel')
  await expect(panel.getByTestId('ai-context')).toContainText('週會')
  // 還沒設定生成模型：說明＋打開設定
  await panel.getByTestId('ai-open-settings').click()
  await expect(page.getByTestId('settings-dialog').getByTestId('ai-generative')).toBeVisible()
  await page.keyboard.press('Escape')
  await setUp(page)
  await expect(panel.getByTestId('ai-input')).toBeVisible()

  // 串流：第一段先出現（還在產生），放行之後才有後面的
  let release!: () => void
  reply = { parts: ['上市日期', '延到**三月**。'], hold: new Promise<void>((r) => (release = r)) }
  await panel.getByTestId('ai-input').fill('上市日期是什麼時候？')
  await panel.getByTestId('ai-input').press('Enter')
  const answer = lastTurn(panel)
  await expect(answer).toHaveAttribute('data-status', 'streaming')
  await expect(answer).toContainText('上市日期')
  await expect(answer).not.toContainText('三月')
  await expect(panel.getByTestId('ai-stop')).toBeVisible()
  release()
  await expect(answer).toHaveAttribute('data-status', 'done')
  // Markdown 有渲染
  await expect(answer.locator('strong')).toHaveText('三月')
  await expect(panel.getByTestId('ai-send')).toBeVisible()

  // 送出的請求：key 由 main 放進去、stream、系統提示帶著這一頁的內容
  expect(seen).toHaveLength(1)
  expect(seen[0]!.auth).toBe('Bearer sk-good')
  expect(seen[0]!.body).toMatchObject({ model: 'test-model', stream: true })
  expect(seen[0]!.body.messages[0]).toMatchObject({ role: 'system' })
  expect(seen[0]!.body.messages[0]!.content).toContain('這週決定把上市日期延到三月。')
  expect(seen[0]!.body.messages[0]!.content).toContain('titled "週會"')
  expect(seen[0]!.body.messages.at(-1)).toEqual({ role: 'user', content: '上市日期是什麼時候？' })

  // 第二個問題：歷史跟著送；頁面內容是送出當下的（剛剛改過的也在）
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('負責人是小明。')
  reply = { parts: ['小明。'] }
  await panel.getByTestId('ai-input').fill('誰負責？')
  await panel.getByTestId('ai-send').click()
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  await expect(lastTurn(panel)).toContainText('小明。')
  expect(seen[1]!.body.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
  expect(seen[1]!.body.messages[2]!.content).toBe('上市日期延到**三月**。')
  expect(seen[1]!.body.messages[0]!.content).toContain('負責人是小明。')

  // 停止：已經出來的字留著
  reply = { parts: ['寫到一半', '不會出現'], hold: new Promise<void>(() => {}) }
  await panel.getByTestId('ai-input').fill('寫一段很長的')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toContainText('寫到一半')
  await panel.getByTestId('ai-stop').click()
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'stopped')
  await expect(lastTurn(panel)).toContainText('寫到一半')
  await expect(panel.getByTestId('ai-send')).toBeVisible()

  // 插入到游標（剛剛游標在筆記最後面）
  const second = panel.getByTestId('ai-turn').nth(3)
  await second.hover()
  await second.getByTestId('ai-insert').click()
  await expect(editor(page)).toContainText('負責人是小明。小明。')

  // 一則回答裡有兩版 Mermaid：每個圖表有自己的「複製」「插入到游標」，只拿第二個
  reply = { parts: ['第一版\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n第二版\n\n', '```mermaid\nflowchart TD\n  X --> Y\n```\n'] }
  await panel.getByTestId('ai-input').fill('畫兩版流程圖')
  await panel.getByTestId('ai-send').click()
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  const charts = lastTurn(panel).getByTestId('preview-mermaid')
  await expect(charts).toHaveCount(2)
  await expect(charts.nth(1).locator('svg')).toBeVisible()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await charts.nth(1).hover()
  await charts.nth(1).getByTestId('code-action-insert').click()
  // 筆記裡直接畫成圖表：只有第二版（X → Y）
  await expect(editor(page).locator('.cm-sd-mermaid svg')).toHaveCount(1)
  await expect(editor(page).locator('.cm-sd-mermaid')).toContainText('X')
  await expect(editor(page).locator('.cm-sd-mermaid')).not.toContainText('A')
  await expect(editor(page)).not.toContainText('第二版')
  await charts.nth(0).hover()
  await charts.nth(0).getByTestId('code-action-copy').click()
  await expect(charts.nth(0).getByTestId('code-action-copy')).toHaveText('已複製')
  // Windows 的剪貼簿會把換行存成 \r\n
  expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')).toBe('```mermaid\nflowchart LR\n  A --> B\n```')

  // 「頁面」分頁跟著目前的頁面：換頁是空的，回來還在；新對話換成空的（原本那段留在列表裡，見 m41）
  await createNote(page, '另一篇')
  await expect(panel.getByTestId('ai-context')).toContainText('另一篇')
  await expect(panel.getByTestId('ai-turn')).toHaveCount(0)
  await treeItem(page, '週會').click()
  await expect(panel.getByTestId('ai-turn')).toHaveCount(8)
  await panel.getByTestId('ai-new').click()
  await expect(panel.getByTestId('ai-turn')).toHaveCount(0)

  // 拖曳左邊的把手調整寬度（往左拖變寬）
  const boxWidth = async () => (await panel.boundingBox())!.width
  const before = await boxWidth()
  const h = (await page.getByTestId('ai-panel-resize').boundingBox())!
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + h.width / 2 - 80, h.y + h.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect.poll(boxWidth).toBeGreaterThan(before + 60)
  const wide = await boxWidth()

  // 快捷鍵關掉、打開：寬度還在
  await page.keyboard.press('ControlOrMeta+j')
  await expect(panel).toBeHidden()
  await page.keyboard.press('ControlOrMeta+j')
  await expect(panel).toBeVisible()
  expect(Math.abs((await boxWidth()) - wide)).toBeLessThanOrEqual(2)
  // 另一組按鍵（Ctrl+Shift+B）也一樣；焦點在編輯器裡也有效。要寫大寫的 B：真的鍵盤按著 Shift 送出的是「B」，
  // 寫小寫 Playwright 會送出「b」，CodeMirror 會當成 Ctrl+B（粗體）
  await page.keyboard.press('ControlOrMeta+Shift+B')
  await expect(panel).toBeHidden()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+Shift+B')
  await expect(panel).toBeVisible()
  // 編輯器裡不會被當成 Ctrl+B（粗體）
  await expect(editor(page)).not.toContainText('**')

  // 按兩下把手恢復預設寬度
  await page.getByTestId('ai-panel-resize').dblclick()
  await expect.poll(boxWidth).toBeLessThan(wide - 60)
})

test('側邊 AI 面板：HTML 頁面附上原始碼、資料庫附上表格；伺服器的錯誤顯示出來（Anthropic 相容）', async () => {
  const { page } = s
  await setUp(page, 'anthropic')

  // HTML 頁面
  await page.getByTestId('new-html').click()
  await expect(page.getByTestId('html-page')).toBeVisible()
  await page.getByTestId('note-title').fill('儀表板')
  await page.getByTestId('note-title').press('Enter')
  await expect(page.locator('[data-testid="html-source"] .cm-content')).toBeFocused()
  await page.keyboard.insertText('<h1 id="total">營收 42</h1>')
  await page.getByTestId('ai-button').click()
  const panel = page.getByTestId('ai-panel')
  reply = { parts: ['這是', '儀表板。'] }
  await panel.getByTestId('ai-input').fill('這頁在做什麼？')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  await expect(lastTurn(panel)).toContainText('這是儀表板。')
  expect(seen[0]!.path).toBe('/v1/messages')
  expect(seen[0]!.apiKey).toBe('sk-good')
  expect(seen[0]!.body).toMatchObject({ model: 'test-model', stream: true, messages: [{ role: 'user', content: '這頁在做什麼？' }] })
  expect(seen[0]!.body.max_tokens).toBeGreaterThan(0)
  expect(seen[0]!.body.system).toContain('HTML page')
  expect(seen[0]!.body.system).toContain('<h1 id="total">營收 42</h1>')

  // 資料庫
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('待辦')
  await expect(treeItem(page, '待辦')).toBeVisible()
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill('買牛奶')
  await page.keyboard.press('Escape')
  await expect(row).toBeHidden()
  await expect(panel.getByTestId('ai-context')).toContainText('待辦')
  await expect(panel.getByTestId('ai-turn')).toHaveCount(0)
  reply = { parts: ['一列。'] }
  await panel.getByTestId('ai-input').fill('有幾列？')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  expect(seen[1]!.body.system).toContain('database')
  expect(seen[1]!.body.system).toContain('titled "待辦"')
  expect(seen[1]!.body.system).toMatch(/\| 買牛奶 \|/)
  expect(seen[1]!.body.system).not.toContain('Open row')

  // 伺服器的錯誤：key 換成錯的
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId('settings-tab-generative').click()
  await settings.getByTestId('ai-generative-key').fill('sk-bad')
  await settings.getByTestId('ai-generative-key-save').click()
  await expect(settings.getByTestId('ai-generative-key')).toHaveValue('')
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await panel.getByTestId('ai-input').fill('再問一次')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel).getByTestId('ai-error')).toContainText('HTTP 401：invalid api key')
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'error')
})

test('筆記裡嵌入的頁面（![[頁面]]）一起交給模型：HTML 頁面省略貼在裡面的函式庫、附頁面卡；找不到的列出來', async () => {
  const { page } = s
  await setUp(page)

  // 被嵌入的 HTML 頁面：前面貼了一整份壓縮過的函式庫，自己寫的在後面
  await page.getByTestId('new-html').click()
  await expect(page.getByTestId('html-page')).toBeVisible()
  await page.getByTestId('note-title').fill('刊物式')
  await page.getByTestId('note-title').press('Enter')
  await expect(page.locator('[data-testid="html-source"] .cm-content')).toBeFocused()
  const library = `/*! three.js r160 | MIT */\n!function(){${'var a=b.c(d);'.repeat(4000)}}();`
  await page.keyboard.insertText(`<title>每日刊物</title><script>${library}</script>\n<h1>頭條</h1><button>換資料來源</button>\n<script>function loadFeed() {}</script>`)
  await expect(treeItem(page, '刊物式')).toBeVisible()

  await createNote(page, '模糊系統')
  await editor(page).click()
  await page.keyboard.insertText('五種版型：\n![[刊物式]]\n![[還沒寫的]]\n')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('embed').first()).toBeVisible()

  await page.getByTestId('ai-button').click()
  const panel = page.getByTestId('ai-panel')
  await panel.getByTestId('ai-input').fill('去看嵌入的頁面')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')

  const system = seen[0]!.body.messages[0]!.content
  expect(system).toContain('titled "模糊系統"')
  expect(system).toContain('The page embeds another page')
  expect(system).toContain('<embedded title="刊物式" kind="html">')
  expect(system).toContain('Title: 每日刊物')
  expect(system).toContain('button "換資料來源"')
  expect(system).toContain('three.js r160 (inline, omitted)')
  expect(system).toContain('function loadFeed() {}')
  expect(system).toContain('[library omitted: three.js r160')
  expect(system).not.toContain('var a=b.c(d);')
  expect(system).toContain('- ![[還沒寫的]] (no page with that title)')

  // 送出了哪些頁面，畫面上看得到
  await expect(panel.getByTestId('ai-attached-embeds')).toContainText('刊物式')
  await expect(panel.getByTestId('ai-attached-skipped')).toContainText('還沒寫的')
  await expect(panel.getByTestId('ai-embeds-truncated')).toHaveCount(0)
})

test('嵌入的頁面太大：每次只附摘要，模型用 read_page 讀需要的部分（讀了什麼看得到）；可以改成附完整內容；伺服器不收工具也答得出來', async () => {
  const { page } = s
  await setUp(page)

  await page.getByTestId('new-html').click()
  await expect(page.getByTestId('html-page')).toBeVisible()
  await page.getByTestId('note-title').fill('儀表板')
  await page.getByTestId('note-title').press('Enter')
  await expect(page.locator('[data-testid="html-source"] .cm-content')).toBeFocused()
  const css = '.card { color: #123456; }\n'.repeat(500)
  const js = 'function step(n) { return n + 1 }\n'.repeat(500)
  await page.keyboard.insertText(`<title>營收儀表板</title><style>${css}</style>\n<button>重新整理</button>\n<script>${js}</script>`)
  await expect(treeItem(page, '儀表板')).toBeVisible()
  await createNote(page, '週報')
  await editor(page).click()
  await page.keyboard.insertText('![[儀表板]]\n')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('embed').first()).toBeVisible()

  await page.getByTestId('ai-button').click()
  const panel = page.getByTestId('ai-panel')
  const system = (i: number) => seen[i]!.body.messages[0]!.content

  // 只附摘要：系統提示很小，沒有樣式和程式碼；模型讀樣式，讀到的交回去
  reply = { parts: ['主色是 #123456。'], call: { name: 'read_page', args: { title: '儀表板', part: 'styles' } } }
  await panel.getByTestId('ai-input').fill('儀表板的主色是什麼？')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  await expect(lastTurn(panel)).toContainText('主色是 #123456。')
  expect(seen).toHaveLength(2)
  expect(seen[0]!.body.tools!.map((x) => x.function.name)).toEqual(['read_page'])
  expect(system(0)).toContain('<embedded title="儀表板" kind="html" brief="true"')
  expect(system(0)).toContain('button "重新整理"')
  expect(system(0)).not.toContain('.card { color')
  expect(system(0)).not.toContain('function step')
  expect(system(0).length).toBeLessThan(4000)
  expect(seen[1]!.body.messages.at(-1)!.content).toContain('.card { color: #123456; }')
  expect(seen[1]!.body.messages.at(-1)!.content).not.toContain('function step')
  await expect(lastTurn(panel).getByTestId('ai-read')).toHaveText('讀了「儀表板」的樣式')
  await expect(panel.getByTestId('ai-attached-embeds')).toContainText('只附摘要')
  await expect(panel.getByTestId('ai-embeds-mode')).toHaveAttribute('data-mode', 'brief')

  // 下一輪：上一輪讀到的樣式不留在歷史裡
  reply = { parts: ['好。'] }
  await panel.getByTestId('ai-input').fill('謝謝')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toContainText('好。')
  expect(seen[2]!.body.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
  expect(JSON.stringify(seen[2]!.body.messages)).not.toContain('.card { color')

  // 伺服器不收工具：不帶工具再問一次，照摘要回答
  rejectTools = true
  reply = { parts: ['只看得到摘要。'] }
  await panel.getByTestId('ai-input').fill('程式碼在做什麼？')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  await expect(lastTurn(panel)).toContainText('只看得到摘要。')
  expect(seen.at(-1)!.body.tools).toBeUndefined()

  // 改成附完整內容：整份原始碼放進系統提示，不帶工具
  await panel.getByTestId('ai-embeds-mode-toggle').click()
  await expect(panel.getByTestId('ai-embeds-mode')).toHaveAttribute('data-mode', 'full')
  reply = { parts: ['每次加一。'] }
  await panel.getByTestId('ai-input').fill('再看一次')
  await panel.getByTestId('ai-input').press('Enter')
  await expect(lastTurn(panel)).toContainText('每次加一。')
  expect(seen.at(-1)!.body.tools).toBeUndefined()
  expect(seen.at(-1)!.body.messages[0]!.content).toContain('function step(n) { return n + 1 }')
  expect(seen.at(-1)!.body.messages[0]!.content).not.toContain('read_page')
})

test('連按兩次 Ctrl/⌘+P：第一次快速切換，第二次 AI 懸浮視窗（帶著打的字），第三次回到快速切換', async () => {
  const { page } = s
  await setUp(page)
  await createNote(page, '機密筆記', '密碼是 swordfish。')
  const switcher = page.getByTestId('switcher-input')
  const quick = page.getByTestId('ai-quick')

  await page.keyboard.press('ControlOrMeta+p')
  await expect(switcher).toBeVisible()
  await expect(page.getByTestId('switcher-ai-hint')).toBeVisible()
  await expect(quick).toBeHidden()
  await switcher.fill('什麼是 CRDT')
  await page.keyboard.press('ControlOrMeta+p')
  await expect(quick).toBeVisible()
  await expect(switcher).toBeHidden()
  const input = quick.getByTestId('ai-input')
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('什麼是 CRDT')

  reply = { parts: ['一種', '資料結構。'] }
  await input.press('Enter')
  await expect(lastTurn(quick)).toHaveAttribute('data-status', 'done')
  await expect(lastTurn(quick)).toContainText('一種資料結構。')
  // 預設不附頁面內容
  expect(seen[0]!.body.messages[0]).toMatchObject({ role: 'system' })
  expect(seen[0]!.body.messages[0]!.content).not.toContain('swordfish')
  expect(seen[0]!.body.messages[0]!.content).not.toContain('<page>')

  // 勾了「附上目前頁面」才附
  await quick.getByTestId('ai-quick-attach').check()
  reply = { parts: ['swordfish'] }
  await input.fill('密碼是什麼？')
  await input.press('Enter')
  await expect(lastTurn(quick)).toHaveAttribute('data-status', 'done')
  expect(seen[1]!.body.messages[0]!.content).toContain('密碼是 swordfish。')

  // 再按一次：回到快速切換；關掉再打開懸浮視窗，對話還在
  await page.keyboard.press('ControlOrMeta+p')
  await expect(switcher).toBeVisible()
  await expect(quick).toBeHidden()
  await page.keyboard.press('ControlOrMeta+p')
  await expect(quick).toBeVisible()
  await expect(quick.getByTestId('ai-turn')).toHaveCount(4)

  // 拖曳右下角調整大小（視窗置中：往左上拖變小，寬度兩邊一起縮）
  // 版面上的大小（offsetWidth 不受打開時縮放動畫的 transform 影響；boundingBox 會）
  const size = () => quick.evaluate((el) => ({ w: (el as HTMLElement).offsetWidth, h: (el as HTMLElement).offsetHeight }))
  /** 等打開的動畫跑完、大小不再變（拖曳的最後幾步可能還沒畫上去），回傳穩定後的大小。把手的位置要等這之後才準。 */
  const settled = async () => {
    await quick.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished.catch(() => null))))
    let last = await size()
    await expect
      .poll(async () => {
        const now = await size()
        const same = Math.abs(now.w - last.w) < 0.5 && Math.abs(now.h - last.h) < 0.5
        last = now
        return same
      }, { intervals: [150] })
      .toBe(true)
    return last
  }
  const drag = async (handle: string, dx: number, dy: number) => {
    const h = (await quick.getByTestId(handle).boundingBox())!
    const x = h.x + h.width / 2
    const y = h.y + h.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 5 })
    await page.mouse.up()
  }
  const viewport = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }))
  const before = await settled()
  expect(before.w, '比以前的 672px 寬').toBeGreaterThan(Math.min(870, viewport.w * 0.9))
  await drag('ai-quick-resize-xy', -100, -120)
  await expect.poll(async () => (await size()).w).toBeLessThan(before.w - 150)
  await expect.poll(async () => (await size()).h).toBeLessThan(before.h - 90)
  const small = await settled()
  // 只拖右邊：只改寬度
  await drag('ai-quick-resize-x', 30, 0)
  await expect.poll(async () => (await size()).w).toBeGreaterThan(small.w + 40)
  const resized = await settled()
  expect(Math.abs(resized.h - small.h)).toBeLessThanOrEqual(2)
  // 關掉再打開：大小還在
  await page.keyboard.press('Escape')
  await expect(quick).toBeHidden()
  await page.keyboard.press('ControlOrMeta+p')
  await page.keyboard.press('ControlOrMeta+p')
  await expect(quick).toBeVisible()
  await expect(quick.getByTestId('ai-turn')).toHaveCount(4)
  const reopened = await settled()
  expect(Math.abs(reopened.w - resized.w)).toBeLessThanOrEqual(2)
  expect(Math.abs(reopened.h - resized.h)).toBeLessThanOrEqual(2)
  // 按兩下把手恢復預設
  await quick.getByTestId('ai-quick-resize-xy').dblclick()
  await expect.poll(async () => (await size()).w).toBeGreaterThan(resized.w + 100)

  await quick.getByTestId('ai-quick-new').click()
  await expect(quick.getByTestId('ai-turn')).toHaveCount(0)

  // 停靠到側邊：側邊面板的「全域」分頁（同一段對話的細節在 m41）
  await quick.getByTestId('ai-quick-to-panel').click()
  await expect(quick).toBeHidden()
  await expect(page.getByTestId('ai-panel')).toHaveAttribute('data-tab', 'global')
  await expect(page.getByTestId('ai-panel').getByTestId('ai-attach')).toBeVisible()

  // 指令面板也找得到
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('ask ai')
  await page.keyboard.press('Enter')
  await expect(quick).toBeVisible()
})

test('附圖片：貼上截圖、選檔、移除；太大的先縮小；圖片和文字一起送，下一輪重送；重開之後還看得到', async () => {
  const { page } = s
  await createNote(page, '設計稿', '首頁')
  await page.getByTestId('ai-button').click()
  const panel = page.getByTestId('ai-panel')
  await setUp(page)
  const input = panel.getByTestId('ai-input')
  await expect(input).toBeVisible()

  /** 在輸入框貼上：一張畫出來的 PNG，加上剪貼簿裡其他格式的內容。 */
  const paste = (width: number, height: number, data: Record<string, string> = {}) =>
    input.evaluate(
      async (el, { width, height, data }) => {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = '#c00'
        ctx.fillRect(0, 0, width, height)
        const blob = await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), 'image/png'))
        const dt = new DataTransfer()
        dt.items.add(new File([blob], 'image.png', { type: 'image/png' }))
        for (const [type, value] of Object.entries(data)) dt.setData(type, value)
        el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      },
      { width, height, data },
    )
  const drafts = panel.getByTestId('ai-image-draft')

  // 截圖（剪貼簿裡只有圖片）：收進來
  await paste(3000, 1500)
  await expect(drafts).toHaveCount(1)
  // 從 Excel 複製（有格式的文字加一張截圖）：當文字貼，不收圖片
  await paste(10, 10, { 'text/plain': 'a\tb', 'text/html': '<table><tr><td>a</td><td>b</td></tr></table>' })
  // 選檔
  await panel.getByTestId('ai-image-input').setInputFiles({
    name: 'dot.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'),
  })
  await expect(drafts).toHaveCount(2)
  await expect(panel.getByTestId('ai-image-preparing')).toHaveCount(0)
  // 不是圖片的檔案不收
  await panel.getByTestId('ai-image-input').setInputFiles({ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') })
  await expect(drafts).toHaveCount(2)
  // 移除第二張
  await drafts.nth(1).getByTestId('ai-image-remove').click()
  await expect(drafts).toHaveCount(1)

  reply = { parts: ['一片紅色。'] }
  await input.fill('這張圖是什麼？')
  await input.press('Enter')
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  await expect(drafts).toHaveCount(0)
  const shown = panel.locator('[data-role="user"]').getByTestId('ai-turn-image')
  await expect(shown).toHaveCount(1)
  await expect.poll(() => shown.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(2000)

  // 送出的請求：圖片在文字前面；3000×1500 縮成 2000×1000 的 JPEG
  type Part = { type: string; text?: string; image_url?: { url: string } }
  const content = seen[0]!.body.messages.at(-1)!.content as unknown as Part[]
  expect(content.map((p) => p.type)).toEqual(['image_url', 'text'])
  expect(content[1]!.text).toBe('這張圖是什麼？')
  const url = content[0]!.image_url!.url
  expect(url.startsWith('data:image/jpeg;base64,')).toBe(true)
  expect(
    await page.evaluate(async (src) => {
      const img = new Image()
      img.src = src
      await img.decode()
      return [img.naturalWidth, img.naturalHeight]
    }, url),
  ).toEqual([2000, 1000])

  // 下一輪：之前的圖片重送
  reply = { parts: ['對。'] }
  await input.fill('確定嗎？')
  await input.press('Enter')
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  const again = seen[1]!.body.messages.find((m) => m.role === 'user')!.content as unknown as Part[]
  expect(again[0]!.image_url!.url).toBe(url)
  expect(seen[1]!.body.messages.at(-1)).toEqual({ role: 'user', content: '確定嗎？' })

  // 只有圖片也可以送
  await paste(20, 10)
  await expect(drafts).toHaveCount(1)
  await panel.getByTestId('ai-send').click()
  await expect(lastTurn(panel)).toHaveAttribute('data-status', 'done')
  expect((seen[2]!.body.messages.at(-1)!.content as unknown as Part[]).map((p) => p.type)).toEqual(['image_url'])

  // 重開：圖片跟著對話存在這台裝置
  await s.app.close()
  s = await launch(s.userData)
  await treeItem(s.page, '設計稿').click()
  const reopened = s.page.getByTestId('ai-panel')
  await expect(reopened).toHaveAttribute('data-tab', 'page')
  const kept = reopened.locator('[data-role="user"]').getByTestId('ai-turn-image')
  await expect(kept).toHaveCount(2)
  await expect.poll(() => kept.first().evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBe(2000)
})
