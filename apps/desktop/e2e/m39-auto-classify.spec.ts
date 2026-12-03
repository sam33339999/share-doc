import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor } from './helpers'

// 自動分類：用假的 Jev 伺服器。正文有「預算」→ 選「工作」信心 0.95（直接貼上）；有「旅行」→ 選「生活」信心 0.6（變成建議）；其他 → 都不符合。

let server: Server
let base = ''
let calls = 0

test.beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.headers.authorization !== 'Bearer jev-key') {
        res.statusCode = 401
        res.end(JSON.stringify({ error: { message: 'bad key' } }))
        return
      }
      if (req.url === '/v1/models') {
        res.end(JSON.stringify({ data: [{ id: 'jev-1.14.0' }, { id: 'jev-1.13.0' }] }))
        return
      }
      calls++
      const j = JSON.parse(body) as { state: string; questions: { label: { criteria: Record<string, string> } } }
      const keys = Object.keys(j.questions.label.criteria)
      const find = (name: string) => keys.find((k) => j.questions.label.criteria[k]!.startsWith(name))
      const [choice, confidence] = j.state.includes('預算')
        ? [find('工作') ?? 'none', 0.95]
        : j.state.includes('旅行')
          ? [find('生活') ?? 'none', 0.6]
          : ['none', 0.99]
      res.end(JSON.stringify({ model: 'jev-1.14.0', answers: { label: { type: 'choice', choice, confidence, probabilities: { [choice]: confidence } } }, usage: { input_tokens: 10, output_tokens: 0 } }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => server.close())

let s: Launched
test.beforeEach(async () => {
  s = await launch()
  calls = 0
  // 停止輸入 300ms 就分類（正式是 30 秒）
  await s.page.evaluate(() => localStorage.setItem('sd:classify-delay-ms', '300'))
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function setUp(page: Page) {
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  // 決策模型：key、Base URL、測試連線
  await settings.getByTestId('settings-nav-ai').click()
  await settings.getByTestId('settings-tab-decision').click()
  await settings.getByTestId('ai-decision').locator('summary').click()
  await settings.getByTestId('ai-decision-base-url').fill(base)
  await settings.getByTestId('ai-decision-key').fill('jev-key')
  await settings.getByTestId('ai-decision-key-save').click()
  await expect(settings.getByTestId('ai-decision-key-status')).toHaveAttribute('data-saved', 'true')
  await settings.getByTestId('ai-decision-models').click()
  await expect(settings.getByTestId('ai-decision-models')).toContainText('2')
  await settings.getByTestId('ai-decision-test').click()
  await expect(settings.getByTestId('ai-decision-test-result')).toHaveAttribute('data-ok', 'true')

  // 標籤和自動分類
  await settings.getByTestId('settings-nav-workspace').click()
  await settings.getByTestId('settings-tab-labels').click()
  for (const [name, desc] of [['工作', '公司的會議、預算和專案'], ['生活', '旅行、家人和興趣']]) {
    await settings.getByTestId('labels-new-name').fill(name!)
    await settings.getByTestId('labels-add').click()
    const item = settings.getByTestId('labels-item').last()
    await item.getByTestId('labels-description').fill(desc!)
    await item.getByTestId('labels-description').press('Enter')
  }
  await expect(settings.getByTestId('classify-no-key')).toHaveCount(0)
  await settings.getByTestId('classify-enabled').click()
  // 開啟前講明內容會送到哪裡
  await expect(page.getByRole('alertdialog')).toContainText(base)
  await page.getByTestId('classify-consent').click()
  await expect(settings.getByTestId('classify-enabled')).toHaveAttribute('data-state', 'checked')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()
}

test('自動分類：編輯後停下來就分類；信心高直接貼上、低的變成建議；內容沒變不再送；批次先估算', async () => {
  const { page } = s
  await setUp(page)
  const chips = page.getByTestId('note-labels').getByTestId('note-label')

  // 信心高：直接貼上（有「自動」記號）
  await createNote(page, '週會', '這週討論了下一季的預算，還有產品上市的時程，每個人負責的部分也都確認好了。細節之後會再補充，大家有問題可以直接留言討論。')
  await expect(chips).toHaveText(['工作'])
  await expect(chips.getByTestId('note-label-auto')).toHaveCount(1)
  const after = calls
  // 沒有再編輯：不會再送
  await page.waitForTimeout(800)
  expect(calls).toBe(after)

  // 拿掉之後，再編輯也不會被貼回來
  await chips.getByTestId('note-label-remove').click()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('另外預算還要再看一次。')
  await expect.poll(() => calls).toBeGreaterThan(after)
  await page.waitForTimeout(300)
  await expect(chips).toHaveCount(0)

  // 信心低：建議，接受後變成貼著的標籤
  await createNote(page, '假期', '下個月想去日本旅行，要先訂機票和住宿，順便看看有什麼好吃的地方可以去。細節之後會再補充，大家有問題可以直接留言討論。')
  const suggestion = page.getByTestId('note-labels').getByTestId('note-label-suggested')
  await expect(suggestion).toHaveAttribute('data-label', '生活')
  await suggestion.getByTestId('note-label-accept').click()
  await expect(chips).toHaveText(['生活'])

  // 都不符合：什麼都不做
  await createNote(page, '雜記', '今天天氣不錯，隨手記一下一些想法，之後再整理成比較完整的文章，先放在這裡。細節之後會再補充，大家有問題可以直接留言討論。')
  await expect.poll(() => calls).toBeGreaterThan(3)
  await expect(page.getByTestId('note-labels').getByTestId('note-label')).toHaveCount(0)
  await expect(page.getByTestId('note-labels').getByTestId('note-label-suggested')).toHaveCount(0)

  // 剛編輯完就換到別篇（還沒等到時間）：離開時馬上送，不會漏掉
  await page.evaluate(() => localStorage.setItem('sd:classify-delay-ms', '60000'))
  await createNote(page, '季度計畫', '下一季的預算要重新分配，產品和行銷各自提出需求，月底前定案。細節之後會再補充，大家有問題可以直接留言討論。')
  await page.locator('[data-testid="tree-item"]').filter({ hasText: '週會' }).click()
  await page.locator('[data-testid="tree-item"]').filter({ hasText: '季度計畫' }).click()
  await expect(page.getByTestId('note-labels').getByTestId('note-label')).toHaveText(['工作'])
  await page.evaluate(() => localStorage.setItem('sd:classify-delay-ms', '300'))
  await page.locator('[data-testid="tree-item"]').filter({ hasText: '雜記' }).click()

  // 立即分類（手動）
  await page.getByTestId('note-label-add').click()
  await page.getByTestId('note-label-classify').click()
  await expect(page.locator('[data-sonner-toast]').last()).toContainText('沒有符合的標籤')

  // 批次：自己編輯過的四篇都分過了，只剩沒人編輯過的「開始使用」；全部重新分類 → 五篇。都先顯示估算
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('classify-batch').click()
  await expect(page.getByTestId('classify-estimate')).toContainText('1 篇筆記')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await settings.getByTestId('classify-batch-all').click()
  await expect(page.getByTestId('classify-estimate')).toContainText('5 篇筆記')
  await expect(page.getByTestId('classify-estimate')).toContainText(base)
  const before = calls
  await page.getByTestId('classify-batch-start').click()
  await expect.poll(() => calls).toBe(before + 5)
  await expect(settings.getByTestId('classify-progress')).toHaveCount(0)
  // 分完之後沒有要做的
  await settings.getByTestId('classify-batch').click()
  await expect(page.getByTestId('classify-estimate')).toContainText('沒有需要分類的筆記')
})
