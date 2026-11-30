import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

test('反向連結：列出連到這篇的筆記，點了就打開；修改、垃圾桶、同名都會更新', async () => {
  const { page } = s
  const panel = page.getByTestId('backlinks')
  const count = page.getByTestId('backlinks-count')
  const items = page.getByTestId('backlink-item')

  await createNote(page, '目標')
  await expect(count).toHaveText('0')
  await expect(panel).toContainText('[[目標]]')

  await createNote(page, '來源甲', '開頭\n請看 [[目標]] 的說明\n')
  await createNote(page, '來源乙', '還沒連')
  await settle(page)

  await treeItem(page, '目標').click()
  await expect(count).toHaveText('1')
  await expect(items).toHaveCount(1)
  await expect(items.first()).toContainText('來源甲')
  await expect(items.first()).toContainText('請看 [[目標]] 的說明')

  // 點了就打開來源
  await items.first().click()
  await expect(page.getByTestId('note-title')).toHaveValue('來源甲')

  // 另一篇加上連結（大小寫、別名都算）
  await treeItem(page, '來源乙').click()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' [[目標|那篇]] ')
  await settle(page)
  await treeItem(page, '目標').click()
  await expect(count).toHaveText('2')
  await expect(items.filter({ hasText: '來源乙' })).toContainText('[[目標|那篇]]')

  // 來源甲丟進垃圾桶就不算
  await treeItem(page, '來源甲').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '移到垃圾桶' }).click()
  await treeItem(page, '目標').click()
  await expect(count).toHaveText('1')
  await expect(items.first()).toContainText('來源乙')

  // 收合後記住
  await page.getByTestId('backlinks-toggle').click()
  await expect(items).toHaveCount(0)
  await page.getByTestId('backlinks-toggle').click()
  await expect(items).toHaveCount(1)

  // 同名、較晚建立的那篇：[[目標]] 不會連到它
  await page.getByTestId('new-note').click()
  await page.getByTestId('note-title').fill('目標')
  await expect(page.getByTestId('backlinks-shadowed')).toBeVisible()
  await expect(items).toHaveCount(0)
})

test('反向連結：資料列的正文也算，點了打開資料列', async () => {
  const { page } = s
  await createNote(page, '規格')
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('任務')
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill('寫 API')
  await row.locator('.cm-content').click()
  await page.keyboard.type('依照 [[規格]] 實作')
  await settle(page)
  await page.keyboard.press('Escape')
  await expect(row).toBeHidden()

  await treeItem(page, '規格').click()
  const item = page.getByTestId('backlink-item')
  await expect(item).toHaveCount(1)
  await expect(item).toContainText('寫 API')
  await expect(item).toContainText('任務')
  await item.click()
  await expect(page.getByTestId('row-page')).toBeVisible()
  await expect(page.getByTestId('row-page').getByTestId('row-title')).toHaveValue('寫 API')
})
