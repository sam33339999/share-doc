import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, settle } from './helpers'

// 標籤：筆記標題下的標籤列（每個模式都有）、從選單建立和貼上、拿掉；設定「工作區 › 分類」管理標籤清單；重開後還在。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

test('筆記的標籤：建立、貼上、拿掉；每個模式都看得到；設定裡改名、寫說明；重開後還在', async () => {
  const { page } = s
  await createNote(page, '週會', '討論專案進度')
  const bar = page.getByTestId('note-labels')
  const chips = bar.getByTestId('note-label')

  // 從「+ 標籤」選單建立新標籤（Enter）並貼上
  await bar.getByTestId('note-label-add').click()
  const menu = page.getByTestId('note-label-menu')
  await menu.getByTestId('note-label-query').fill('工作')
  await menu.getByTestId('note-label-query').press('Enter')
  await menu.getByTestId('note-label-query').fill('生活')
  await menu.getByTestId('note-label-create').click()
  await expect(chips).toHaveText(['工作', '生活'])
  // 選單裡再點一次 = 拿掉
  await menu.locator('[data-testid="note-label-option"][data-label="生活"]').click()
  await expect(chips).toHaveText(['工作'])
  await page.keyboard.press('Escape')

  // 每個模式都看得到標籤列（模式清單從畫面讀）
  const modes = await page.locator('[data-region="mode-switch"] [role="radio"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')!))
  expect(modes.length).toBeGreaterThanOrEqual(4)
  for (const m of modes) {
    await page.getByTestId(m).click()
    await expect(page.getByTestId('note-labels').getByTestId('note-label'), m).toHaveText(['工作'])
  }

  // 設定「工作區 › 分類」：改名、寫說明
  await page.getByTestId('open-settings').click()
  const settings = page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-workspace').click()
  await settings.getByTestId('settings-tab-labels').click()
  const items = settings.getByTestId('labels-item')
  await expect(items).toHaveCount(2)
  // 依加入的順序：工作、生活
  const work = items.nth(0)
  await expect(work.getByTestId('labels-name')).toHaveValue('工作')
  await work.getByTestId('labels-description').fill('公司的會議和專案')
  await work.getByTestId('labels-description').press('Enter')
  await work.getByTestId('labels-name').fill('公司')
  await work.getByTestId('labels-name').press('Enter')
  // 新增一個標籤
  await settings.getByTestId('labels-new-name').fill('讀書')
  await settings.getByTestId('labels-add').click()
  await expect(items).toHaveCount(3)
  // 刪掉沒有筆記貼著的「生活」：不用確認
  await expect(items.nth(1).getByTestId('labels-name')).toHaveValue('生活')
  await items.nth(1).getByTestId('labels-delete').click()
  await expect(items).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(chips).toHaveText(['公司'])

  // 拿掉
  await chips.first().getByTestId('note-label-remove').click()
  await expect(chips).toHaveCount(0)
  await bar.getByTestId('note-label-add').click()
  await menu.locator('[data-testid="note-label-option"][data-label="公司"]').click()
  await page.keyboard.press('Escape')
  await expect(chips).toHaveText(['公司'])

  // 重開後還在
  await settle(page)
  await s.app.close()
  s = await launch(s.userData)
  await s.page.locator('[data-testid="tree-item"]').filter({ hasText: '週會' }).click()
  await expect(s.page.getByTestId('note-labels').getByTestId('note-label')).toHaveText(['公司'])
  await s.page.getByTestId('open-settings').click()
  await expect(s.page.getByTestId('settings-dialog').getByTestId('labels-description').first()).toHaveValue('公司的會議和專案')
})
