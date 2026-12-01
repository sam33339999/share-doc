import { expect, test, type Page } from '@playwright/test'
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

/** 網址的 hash 拆成 [工作區, 頁面, 資料列]。 */
const route = (page: Page) => decodeURIComponent(new URL(page.url()).hash).replace(/^#\//, '').split('/').filter(Boolean)

test('網址記著開的頁面：上一頁 / 下一頁、重新載入回到同一頁', async () => {
  const { page } = s
  await createNote(page, '甲')
  await createNote(page, '乙')
  await treeItem(page, '甲').click()
  await expect.poll(() => route(page).length).toBe(2)
  const [ws, a] = route(page)
  await treeItem(page, '乙').click()
  await expect.poll(() => route(page)[1]).not.toBe(a)
  expect(route(page)[0]).toBe(ws)

  await page.goBack()
  await expect(page.getByTestId('note-title')).toHaveValue('甲')
  await page.goForward()
  await expect(page.getByTestId('note-title')).toHaveValue('乙')
  await expect(page).toHaveTitle('乙 - share-doc')

  // 手動改網址（例如貼上的連結）
  await page.evaluate((h) => (location.hash = h), `#/${ws}/${a}`)
  await expect(page.getByTestId('note-title')).toHaveValue('甲')

  await settle(page)
  await page.reload()
  await expect(page.getByTestId('note-title')).toHaveValue('甲')
})

test('資料列也在網址裡：關掉資料列後按上一頁會再打開', async () => {
  const { page } = s
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('任務')
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill('寫測試')
  await expect.poll(() => route(page).length).toBe(3)
  await page.keyboard.press('Escape')
  await expect(row).toBeHidden()
  await expect.poll(() => route(page).length).toBe(2)
  await page.goBack()
  await expect(row).toBeVisible()
  await expect(row.getByTestId('row-title')).toHaveValue('寫測試')
})

test('在新視窗開啟：兩個視窗同時編輯，互相看得到；Ctrl+點一下也是開新視窗', async () => {
  const { app, page } = s
  await createNote(page, '共用筆記', '第一個視窗寫的')
  await createNote(page, '另一篇')
  await treeItem(page, '共用筆記').click()

  await treeItem(page, '共用筆記').click({ button: 'right' })
  const [win2] = await Promise.all([app.waitForEvent('window'), page.getByTestId('tree-open-window').click()])
  await win2.locator('[data-region="app"]').waitFor({ timeout: 30_000 })
  await expect(win2.getByTestId('note-title')).toHaveValue('共用筆記')
  await expect(editor(win2)).toContainText('第一個視窗寫的')

  // 第二個視窗打字 → 第一個視窗看得到；反過來也一樣
  await editor(win2).click()
  await win2.keyboard.press('ControlOrMeta+End')
  await win2.keyboard.press('Enter')
  await win2.keyboard.type('第二個視窗加的')
  await expect(editor(page)).toContainText('第二個視窗加的')
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('再回到第一個')
  await expect(editor(win2)).toContainText('再回到第一個')

  // 各自開不同的頁面
  await treeItem(win2, '另一篇').click()
  await expect(win2.getByTestId('note-title')).toHaveValue('另一篇')
  await expect(page.getByTestId('note-title')).toHaveValue('共用筆記')

  const [win3] = await Promise.all([app.waitForEvent('window'), treeItem(page, '另一篇').click({ modifiers: ['ControlOrMeta'] })])
  await win3.locator('[data-region="app"]').waitFor({ timeout: 30_000 })
  await expect(win3.getByTestId('note-title')).toHaveValue('另一篇')
  await expect(page.getByTestId('note-title')).toHaveValue('共用筆記')
})

test('一個視窗換工作區，其他視窗跟著換', async () => {
  const { app, page } = s
  await createNote(page, '第一個工作區的筆記')
  await treeItem(page, '第一個工作區的筆記').click({ button: 'right' })
  const [win2] = await Promise.all([app.waitForEvent('window'), page.getByTestId('tree-open-window').click()])
  await win2.locator('[data-region="app"]').waitFor({ timeout: 30_000 })
  await expect(win2.getByTestId('note-title')).toHaveValue('第一個工作區的筆記')

  await page.getByTestId('workspace-switcher').click()
  await page.getByRole('menuitem', { name: /建立工作區/ }).click()
  await page.getByRole('dialog').getByRole('textbox').fill('第二個')
  await page.getByRole('dialog').getByRole('button', { name: '建立' }).click()
  await expect(page.getByTestId('workspace-name')).toHaveText('第二個')
  await expect(win2.getByTestId('workspace-name')).toHaveText('第二個')
  await expect(treeItem(win2, '第一個工作區的筆記')).toHaveCount(0)
})

test('外部連結 share-doc://open/… 打開那一頁', async () => {
  const { app, page } = s
  await createNote(page, '目標')
  await expect.poll(() => route(page).length).toBe(2)
  const [ws, id] = route(page)
  await createNote(page, '別篇')
  await expect(page.getByTestId('note-title')).toHaveValue('別篇')
  // macOS 用 open-url 送來；Windows、Linux 是第二個執行個體的參數，也走同一個函式
  await app.evaluate(({ app }, url) => app.emit('open-url', { preventDefault() {} }, url), `share-doc://open/${ws}/${id}`)
  await expect(page.getByTestId('note-title')).toHaveValue('目標')
})
