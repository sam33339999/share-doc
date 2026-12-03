import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'

// AI 設定：用假的 OpenAI／Anthropic 相容伺服器測試「抓模型清單」「測試連線」；key 從 main process 送出（renderer 拿不到）。

interface Seen {
  path: string
  auth?: string
  apiKey?: string
  version?: string
  body: string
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
    const body = await read(req)
    const path = (req.url ?? '').split('?')[0]!
    seen.push({ path, auth: req.headers.authorization, apiKey: req.headers['x-api-key'] as string | undefined, version: req.headers['anthropic-version'] as string | undefined, body })
    res.setHeader('content-type', 'application/json')
    const authed = req.headers.authorization === 'Bearer sk-good' || req.headers['x-api-key'] === 'sk-good'
    if (!authed) {
      res.statusCode = 401
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
      return
    }
    if (path === '/v1/models') res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }] }))
    else if (path === '/v1/chat/completions') res.end(JSON.stringify({ choices: [{ message: { content: 'OK from openai' } }] }))
    else if (path === '/v1/messages') res.end(JSON.stringify({ content: [{ type: 'text', text: 'OK from anthropic' }] }))
    else {
      res.statusCode = 404
      res.end('{}')
    }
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

test('AI 設定：生成模型的 key、抓模型清單、測試連線（OpenAI 和 Anthropic 相容）', async () => {
  const { page } = s
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId('settings-tab-generative').click()
  const panel = settings.getByTestId('ai-generative')

  // OpenAI 相容（預設）：換成假的伺服器
  await panel.getByTestId('ai-generative-base-url').fill(`${base}/v1`)
  const status = panel.getByTestId('ai-generative-key-status')
  await expect(status).toHaveAttribute('data-state', 'none')
  // 還沒儲存連線：Host 不送出
  await panel.getByTestId('ai-generative-models').click()
  await expect(panel).toContainText('還沒儲存連線')
  expect(seen).toHaveLength(0)
  // 儲存連線但沒有 key：伺服器拒絕，顯示它的錯誤
  await panel.getByTestId('ai-generative-key-save').click()
  await expect(status).toHaveAttribute('data-state', 'ready')
  await expect(status).toHaveAttribute('data-saved', 'false')
  await panel.getByTestId('ai-generative-models').click()
  await expect(panel).toContainText('HTTP 401：invalid api key')

  await panel.getByTestId('ai-generative-key').fill('sk-good')
  await panel.getByTestId('ai-generative-key-save').click()
  await expect(panel.getByTestId('ai-generative-key-status')).toHaveAttribute('data-saved', 'true')
  await expect(panel.getByTestId('ai-generative-key')).toHaveValue('')

  await panel.getByTestId('ai-generative-models').click()
  await expect(panel.getByTestId('ai-generative-models')).toContainText('2')
  await panel.getByTestId('ai-generative-model').fill('model-a')
  await panel.getByTestId('ai-generative-test').click()
  await expect(panel.getByTestId('ai-generative-test-result')).toHaveAttribute('data-ok', 'true')
  await expect(panel.getByTestId('ai-generative-test-result')).toContainText('OK from openai')
  const chat = seen.find((x) => x.path === '/v1/chat/completions')!
  expect(chat.auth).toBe('Bearer sk-good')
  expect(JSON.parse(chat.body)).toMatchObject({ model: 'model-a' })

  // Anthropic 相容：自己改過的 Base URL 保留；key 用 x-api-key 送
  await panel.getByTestId('ai-protocol-anthropic').click()
  await panel.getByTestId('ai-generative-base-url').fill(base)
  await panel.getByTestId('ai-generative-test').click()
  await expect(panel.getByTestId('ai-generative-test-result')).toContainText('OK from anthropic')
  const msg = seen.find((x) => x.path === '/v1/messages')!
  expect(msg.apiKey).toBe('sk-good')
  expect(msg.auth).toBeUndefined()
  expect(msg.version).toBe('2023-06-01')

  // renderer 拿不到 key：頁面上沒有任何地方有它
  expect(await page.content()).not.toContain('sk-good')

  // Base URL 換到別的來源：還沒重新儲存前不會送出，key 不會被帶過去
  const other = base.replace('127.0.0.1', 'localhost')
  await panel.getByTestId('ai-generative-base-url').fill(other)
  await expect(status).toHaveAttribute('data-state', 'stale')
  const before = seen.length
  await panel.getByTestId('ai-generative-test').click()
  await expect(panel.getByTestId('ai-generative-test-result')).toHaveAttribute('data-ok', 'false')
  await expect(panel.getByTestId('ai-generative-test-result')).toContainText('還沒儲存連線')
  expect(seen).toHaveLength(before)
  await panel.getByTestId('ai-generative-base-url').fill(base)
  await expect(status).toHaveAttribute('data-saved', 'true')

  // 設定存在這台裝置：關掉再打開還在
  await page.keyboard.press('Escape')
  await page.getByTestId('open-settings').click()
  await expect(settings.getByTestId('ai-protocol-anthropic')).toHaveAttribute('aria-checked', 'true')
  await expect(settings.getByTestId('ai-generative-base-url')).toHaveValue(base)

  // 刪掉 key
  await settings.getByTestId('ai-generative-key-delete').click()
  await expect(settings.getByTestId('ai-generative-key-status')).toHaveAttribute('data-state', 'none')
})
