import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle } from './helpers'

// 用 AI 出卡片：選取筆記裡的文字，工具列的「用 AI 出成複習卡片」→ AI 建議的卡片可以改、可以刪，確定後加在那一段下面，複習頁找得到。
// 還沒設定 AI 時帶去設定。假的 OpenAI 相容伺服器回固定的內容（含不是卡片的廢話，應該被丟掉）。

let server: Server
let base = ''
const prompts: string[] = []
test.beforeAll(async () => {
  server = createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      prompts.push((JSON.parse(b || '{}') as { messages?: { content: string }[] }).messages?.at(-1)?.content ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '以下是卡片：\n1. 光合作用的產物 :: 葡萄糖和氧氣\n2. 光合作用發生在{{葉綠體}}\n3. 多餘的一張 :: 不要\n希望有幫助' } }] }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
test.afterAll(() => void server.close())

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function selectAll(page: Page) {
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+a')
}

test('用 AI 出卡片：選取文字 → 建議的卡片可以改、可以刪 → 加在那一段下面，複習頁找得到', async () => {
  const { page } = s
  await createNote(page, '生物')
  await editor(page).click()
  await page.keyboard.insertText('植物在葉綠體裡進行光合作用，產生葡萄糖和氧氣。')

  // 還沒設定 AI：說明＋打開設定
  await selectAll(page)
  await page.getByTestId('toolbar-cards').click()
  const dlg = page.getByTestId('cards-dialog')
  await dlg.getByTestId('cards-open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  const panel = settings.getByTestId('ai-generative')
  await panel.getByTestId('ai-generative-base-url').fill(`${base}/v1`)
  await panel.getByTestId('ai-generative-key').fill('sk-good')
  await panel.getByTestId('ai-generative-key-save').click()
  await expect(panel.getByTestId('ai-generative-key-status')).toHaveAttribute('data-saved', 'true')
  await panel.getByTestId('ai-generative-model').fill('test-model')
  await page.keyboard.press('Escape')
  await expect(settings).toBeHidden()

  await selectAll(page)
  await page.getByTestId('toolbar-cards').click()
  const inputs = dlg.getByTestId('cards-input')
  await expect(inputs).toHaveCount(3)
  expect(prompts.at(-1)).toContain('<material>\n植物在葉綠體裡進行光合作用，產生葡萄糖和氧氣。\n</material>')
  // 改第一張、刪第三張；改成不是卡片的格式就不能加
  await inputs.nth(0).fill('光合作用產生什麼？ :: 葡萄糖和氧氣')
  await dlg.getByTestId('cards-remove').nth(2).click()
  await expect(dlg.getByTestId('cards-save')).toHaveText('加進筆記（2）')
  await inputs.nth(1).fill('沒有格式')
  await expect(dlg.getByTestId('cards-save')).toHaveText('加進筆記（1）')
  await inputs.nth(1).fill('光合作用發生在{{葉綠體}}')
  await dlg.getByTestId('cards-save').click()
  await expect(dlg).toBeHidden()
  await expect(page.getByText('加了 2 張卡片')).toBeVisible()
  await expect(editor(page)).toContainText('光合作用產生什麼？ :: 葡萄糖和氧氣')
  await expect(page.getByTestId('markdown-editor').locator('.cm-sd-cloze')).toHaveText('葉綠體')
  await settle(page)

  await page.getByTestId('open-review').click()
  await expect(page.getByTestId('review-start')).toHaveText('開始複習（2）')
  // 有卡片之後，「怎麼做卡片」在上面有入口
  await page.getByTestId('review-howto-button').click()
  await expect(page.getByTestId('review-howto')).toBeInViewport()
  await expect(page.getByTestId('review-howto')).toContainText('用 AI 出題')
})

test('「開始使用」介紹了卡片的語法，但示範本身不算卡片', async () => {
  const { page } = s
  await page.locator('[data-testid="tree-item"]', { hasText: '開始使用' }).click()
  await expect(editor(page)).toContainText('問題 :: 答案')
  await page.getByTestId('open-review').click()
  await expect(page.getByTestId('review-empty')).toBeVisible()
})
