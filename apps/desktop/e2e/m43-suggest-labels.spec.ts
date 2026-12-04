import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote } from './helpers'

// 根據筆記建議標籤：一台假的伺服器同時當生成模型（OpenAI 相容，回建議的 JSON）和決策模型（Jev，正文有「預算」選「工作」）。

let server: Server
let base = ''
/** 送給生成模型的提示詞。 */
const prompts: string[] = []
let jevCalls = 0
/** 生成模型下一次要回的文字。 */
let answer = ''

const SUGGESTIONS = JSON.stringify({
  labels: [
    { name: '工作', description: '公司的會議、預算和專案', notes: [2] },
    { name: '旅行', description: '出遊的計畫和紀錄', notes: [3] },
    { name: '讀書', description: '書摘和心得', notes: [] },
  ],
})

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      const path = (req.url ?? '').split('?')[0]
      if (path === '/v1/chat/completions') {
        const j = JSON.parse(raw) as { messages: { content: string }[] }
        prompts.push(j.messages[0]!.content)
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: answer } }] }))
      } else if (path === '/v1/systemone') {
        jevCalls++
        const j = JSON.parse(raw) as { state: string; questions: { label: { criteria: Record<string, string> } } }
        const c = j.questions.label.criteria
        const choice = (j.state.includes('預算') && Object.keys(c).find((k) => c[k]!.startsWith('工作'))) || 'none'
        res.end(JSON.stringify({ model: 'jev-1.14.0', answers: { label: { type: 'choice', choice, confidence: 0.95, probabilities: { [choice]: 0.95 } } } }))
      } else {
        res.end(JSON.stringify({ data: [{ id: 'model-a' }] }))
      }
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => server.close())

let s: Launched
test.beforeEach(async () => {
  s = await launch()
  prompts.length = 0
  jevCalls = 0
  answer = SUGGESTIONS
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function openLabels(page: Page) {
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-workspace').click()
  await settings.getByTestId('settings-tab-labels').click()
  return settings
}

test('建議標籤：沒設生成模型先引導去設定；送出前講明送什麼；勾選修改後才建立；接著分類現有的筆記', async () => {
  const { page } = s
  await createNote(page, '週會', '這週討論了下一季的預算，還有產品上市的時程，每個人負責的部分也都確認好了。細節之後會再補充，大家有問題可以直接留言討論。')
  await createNote(page, '京都', '下個月想去京都旅行，要先訂機票和住宿，順便看看有什麼好吃的地方可以去。細節之後會再補充，大家有問題可以直接留言討論。')

  const settings = await openLabels(page)
  const dialog = page.getByTestId('labels-suggest-dialog')

  // 還沒設定生成模型：說明原因，按鈕直接帶到設定的地方
  await settings.getByTestId('labels-suggest').click()
  await expect(dialog).toHaveAttribute('data-step', 'setup')
  await dialog.getByTestId('labels-suggest-open-ai').click()
  const gen = settings.getByTestId('ai-generative')
  await gen.getByTestId('ai-generative-base-url').fill(`${base}/v1`)
  await gen.getByTestId('ai-generative-key').fill('sk-good')
  await gen.getByTestId('ai-generative-key-save').click()
  await expect(gen.getByTestId('ai-generative-key-status')).toHaveAttribute('data-saved', 'true')
  await gen.getByTestId('ai-generative-model').fill('model-a')

  // 送出前：幾篇、送到哪裡；取消就什麼都不送
  await settings.getByTestId('settings-nav-workspace').click()
  await settings.getByTestId('settings-tab-labels').click()
  await settings.getByTestId('labels-suggest').click()
  await expect(dialog).toHaveAttribute('data-step', 'confirm')
  await expect(dialog.getByTestId('labels-suggest-message')).toContainText(`${base}/v1`)
  await expect(dialog.getByTestId('labels-suggest-message')).toContainText('3 篇筆記')
  expect(prompts).toHaveLength(0)

  // 模型回了看不懂的東西：顯示原因，可以再試
  answer = '抱歉，我沒辦法'
  await dialog.getByTestId('labels-suggest-send').click()
  await expect(dialog).toHaveAttribute('data-step', 'error')
  await expect(dialog.getByTestId('labels-suggest-message')).toContainText('抱歉，我沒辦法')
  answer = SUGGESTIONS
  await dialog.getByTestId('labels-suggest-retry').click()

  // 建議：名稱、說明、舉例的筆記；這時候還沒有建立任何標籤
  const items = dialog.getByTestId('labels-suggest-item')
  await expect(items).toHaveCount(3)
  await expect(items.nth(0).getByTestId('labels-suggest-name')).toHaveValue('工作')
  await expect(items.nth(0).getByTestId('labels-suggest-examples')).toContainText('週會')
  await expect(settings.getByTestId('labels-item')).toHaveCount(0)
  expect(prompts[1]).toContain('title="週會"')
  expect(prompts[1]).toContain('預算')

  // 改名、改說明、不要其中一個
  await items.nth(1).getByTestId('labels-suggest-name').fill('出遊')
  await items.nth(2).getByTestId('labels-suggest-check').click()
  await expect(dialog.getByTestId('labels-suggest-create')).toContainText('2')
  await dialog.getByTestId('labels-suggest-create').click()
  await expect(dialog).toHaveAttribute('data-step', 'done')
  await expect(settings.getByTestId('labels-item')).toHaveCount(2)
  await expect(settings.locator('[data-testid="labels-item"][data-label="出遊"]').getByTestId('labels-description')).toHaveValue('出遊的計畫和紀錄')

  // 這台裝置沒有決策模型：講明標籤不會自己貼上去，帶到設定
  await dialog.getByTestId('labels-suggest-open-decision').click()
  const dec = settings.getByTestId('ai-decision')
  await dec.getByTestId('ai-decision-base-url').fill(base)
  await dec.getByTestId('ai-decision-key').fill('jev-key')
  await dec.getByTestId('ai-decision-key-save').click()
  await expect(dec.getByTestId('ai-decision-key-status')).toHaveAttribute('data-saved', 'true')

  // 再建議一次：現有的標籤會告訴模型，同名的建議不會再出現；建立後直接接批次分類（先估算）
  await settings.getByTestId('settings-nav-workspace').click()
  await settings.getByTestId('settings-tab-labels').click()
  await settings.getByTestId('labels-suggest').click()
  await dialog.getByTestId('labels-suggest-send').click()
  await expect(items).toHaveCount(2)
  await expect(items.nth(0).getByTestId('labels-suggest-name')).toHaveValue('旅行')
  expect(prompts.at(-1)).toContain('- 工作: 公司的會議、預算和專案')
  await items.nth(0).getByTestId('labels-suggest-check').click()
  await dialog.getByTestId('labels-suggest-create').click()
  await expect(settings.getByTestId('labels-item')).toHaveCount(3)
  // 順便開啟自動分類（預設不勾；講明內容會送到哪裡）
  await expect(settings.getByTestId('classify-enabled')).toHaveAttribute('data-state', 'unchecked')
  await expect(dialog).toContainText(base)
  await dialog.getByTestId('labels-suggest-auto').click()
  await dialog.getByTestId('labels-suggest-classify').click()
  await expect(page.getByTestId('classify-estimate')).toContainText('3 篇筆記')
  await page.getByTestId('classify-batch-start').click()
  await expect.poll(() => jevCalls).toBe(3)
  await expect(settings.getByTestId('classify-progress')).toHaveCount(0)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  // 結果留在畫面上：貼了幾篇、幾篇沒有適合的；標籤清單看得到各貼了幾篇
  await expect(settings.getByTestId('classify-result')).toContainText('貼上標籤 1 篇')
  await expect(settings.getByTestId('classify-result')).toContainText('不用動 2 篇')
  await expect(settings.locator('[data-testid="labels-item"][data-label="工作"]').getByTestId('labels-count')).toHaveText('1 篇')
  await expect(settings.getByTestId('classify-enabled')).toHaveAttribute('data-state', 'checked')
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
  await page.locator('[data-testid="tree-item"]').filter({ hasText: '週會' }).click()
  await expect(page.getByTestId('note-labels').getByTestId('note-label')).toHaveText(['工作'])
})
