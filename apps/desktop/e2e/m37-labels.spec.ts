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

  // 側欄：這篇後面有標籤的色點；點筆記上的標籤，側欄改成列出貼著它的筆記
  const tree = page.locator('[data-testid="tree-item"]')
  await expect(tree.filter({ hasText: '週會' }).locator('[data-testid="tree-label-dots"] [data-label="工作"]')).toHaveCount(1)
  await expect(tree.filter({ hasText: '開始使用' }).getByTestId('tree-label-dots')).toHaveCount(0)
  await chips.first().getByTestId('note-label-show').click()
  await expect(page.getByTestId('label-note')).toHaveText(['週會'])
  await expect(page.getByTestId('label-filter-button')).toContainText('工作')
  await expect(page.getByTestId('label-filter-button')).toContainText('1 篇')
  await expect(tree).toHaveCount(0)
  // 從選單換一個沒有筆記的標籤；取消篩選回到整棵樹
  await page.getByTestId('label-filter-button').click()
  await page.locator('[data-testid="label-filter-option"][data-label="生活"]').click()
  await expect(page.getByTestId('label-notes-empty')).toContainText('生活')
  await page.getByTestId('label-filter-clear').click()
  await expect(tree.filter({ hasText: '開始使用' })).toBeVisible()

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
  // 點標籤的篇數：關掉設定，側欄列出貼著它的筆記；清單裡點了就打開
  await expect(items.nth(0).getByTestId('labels-count')).toHaveText('1 篇')
  await items.nth(0).getByTestId('labels-count').click()
  await expect(settings).toBeHidden()
  await page.getByTestId('label-note').click()
  await expect(chips).toHaveText(['公司'])
  // 拿掉標籤，清單跟著空了
  await chips.first().getByTestId('note-label-remove').click()
  await expect(page.getByTestId('label-notes-empty')).toBeVisible()
  await page.getByTestId('label-filter-clear').click()
  await bar.getByTestId('note-label-add').click()
  await menu.locator('[data-testid="note-label-option"][data-label="公司"]').click()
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

test('標題比側欄寬時，標籤的色點還是留在側欄裡（那一列的最右邊）', async () => {
  const { page } = s
  const long = '一個非常非常長的標題 Runtime Qwen4-35B-A3B-Jetson-AGX-Orin-64GB 部署筆記'
  await createNote(page, long)
  await page.getByTestId('note-labels').getByTestId('note-label-add').click()
  const query = page.getByTestId('note-label-menu').getByTestId('note-label-query')
  await query.fill('工作')
  await query.press('Enter')
  await page.keyboard.press('Escape')

  const row = page.locator('[data-testid="tree-item"]').filter({ hasText: long })
  const dots = row.getByTestId('tree-label-dots')
  await expect(dots).toBeVisible()
  const side = (await page.locator('[data-region="sidebar"]').boundingBox())!
  const box = (await dots.boundingBox())!
  const title = (await row.locator('.sd-tree-title').boundingBox())!
  // 色點整個在側欄裡，而且在標題的右邊（標題讓出位置、被截成「…」）
  expect(box.x + box.width).toBeLessThanOrEqual(side.x + side.width)
  expect(box.x).toBeGreaterThanOrEqual(title.x + title.width)
})
