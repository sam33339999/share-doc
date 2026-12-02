import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

// 我的任務：選「我是哪個人員」（沒有帳號時記在這台裝置）之後，列出人員欄位有我的資料列（依日期分組、打勾完成）
// 和正文裡 @ 到我的待辦（打勾會改正文）；指派給我的日期明天到期，通知收件匣有提醒，點了打開那一列。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function addProp(page: Page, name: string, type: string) {
  await page.getByTestId('add-prop').click()
  const dlg = page.getByTestId('property-dialog')
  await dlg.getByTestId('prop-name').fill(name)
  await dlg.getByTestId('prop-type').click()
  await page.getByRole('option', { name: type, exact: true }).click()
  await dlg.getByTestId('prop-save').click()
  await expect(dlg).toBeHidden()
}

async function addRow(page: Page, title: string) {
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill(title)
  await page.keyboard.press('Escape')
  await expect(row).toBeHidden()
}

const row = (page: Page, title: string) =>
  page.getByTestId('table-row').filter({ has: page.locator(`[data-testid="title-input"][value="${title}"]`) })

async function pickPerson(page: Page, title: string, name: string) {
  await row(page, title).getByRole('cell').nth(1).locator('button').first().click()
  await page.getByPlaceholder('搜尋或新增人員…').fill(name)
  await page.getByRole('option', { name: new RegExp(`(新增「${name}」|${name})`) }).first().click()
  await page.keyboard.press('Escape')
}

const pad = (n: number) => String(n).padStart(2, '0')
const dayFromNow = (n: number) => {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

test('我的任務：指派給我的資料列、@ 到我的待辦、日期提醒', async () => {
  const { page } = s
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('任務')
  await expect(treeItem(page, '任務')).toBeVisible()
  await addProp(page, '負責人', '人員')
  await addProp(page, '截止', '日期')
  await addProp(page, '完成', '核取方塊')
  await addRow(page, '寫報告')
  await addRow(page, '買菜')
  await pickPerson(page, '寫報告', '小明')
  await pickPerson(page, '買菜', 'Amy')
  const due = row(page, '寫報告').locator('input[type="date"]')
  await due.fill(dayFromNow(1))
  await due.press('Enter')
  await expect(due).toHaveValue(dayFromNow(1))

  await createNote(page, '週會', '- [ ] 準備投影片 @小明')
  await createNote(page, '雜事', '- [ ] 訂會議室')
  await settle(page)

  // 還沒選自己是誰：提示、沒有通知按鈕
  await page.getByTestId('open-my-tasks').click()
  const tasks = page.getByTestId('my-tasks-page')
  await expect(tasks.getByTestId('my-tasks-hint')).toBeVisible()
  await expect(page.getByTestId('notifications-button')).toHaveCount(0)
  // 沒有名字可以比對：列出全部的待辦（新工作區的「開始使用」也有兩個練習用的待辦）
  const all = ['準備投影片 @小明', '勾一下這個待辦', '打 `/` 插入一個表格', '訂會議室']
  await expect(tasks.getByTestId('my-checklist-text')).toHaveText(all)

  // 我是小明
  await tasks.getByTestId('my-tasks-me').selectOption({ label: '小明' })
  await expect(tasks.getByTestId('my-task-title')).toHaveText(['寫報告'])
  await expect(tasks.getByTestId('my-tasks-soon')).toContainText('寫報告')
  await expect(tasks.getByTestId('my-task-date')).toHaveText(`截止 ${dayFromNow(1)}`)
  await expect(tasks.getByTestId('my-checklist-text')).toHaveText(['準備投影片 @小明'])
  await tasks.getByTestId('my-checklist-all').click()
  await expect(tasks.getByTestId('my-checklist-text')).toHaveText(all)
  await tasks.getByTestId('my-checklist-mine').click()

  // 明天到期：通知收件匣有提醒，點了打開那一列
  await expect(page.getByTestId('notifications-unread')).toHaveText('1')
  await page.getByTestId('notifications-button').click()
  const n = page.getByTestId('notification')
  await expect(n).toHaveAttribute('data-reason', 'due')
  await expect(n).toContainText('「任務/寫報告」的「截止」明天到期')
  await n.click()
  await expect(page.getByTestId('row-page').getByTestId('row-title')).toHaveValue('寫報告')
  await expect(page.getByTestId('notifications-unread')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // 打勾完成：資料庫的「完成」欄位跟著打勾
  await page.getByTestId('open-my-tasks').click()
  await tasks.getByTestId('my-task-done').click()
  await expect(tasks.getByTestId('my-task-title')).toHaveCount(0)
  await expect(tasks.getByTestId('my-tasks-show-done')).toHaveText('顯示已完成（1）')
  await tasks.getByTestId('my-tasks-show-done').click()
  await expect(tasks.getByTestId('my-task-row')).toHaveAttribute('data-done', 'true')

  // 待辦打勾：從清單消失，正文變成 [x]
  await tasks.getByTestId('my-checklist-done').click()
  await expect(tasks.getByTestId('my-checklist-empty')).toBeVisible()
  await treeItem(page, '週會').click()
  // 混合模式把 `[x]` 畫成打勾的核取方塊
  await expect(editor(page)).toContainText('準備投影片 @小明')
  await expect(editor(page).locator('.cm-sd-checkbox')).toBeChecked()

  await treeItem(page, '任務').click()
  await expect(row(page, '寫報告').getByRole('checkbox', { name: '完成' })).toBeChecked()

  // 重新開啟後還記得自己是誰（沒有帳號：記在這台裝置）
  await settle(page)
  await s.app.close()
  s = await launch(s.userData)
  await s.page.getByTestId('open-my-tasks').click()
  await expect(s.page.getByTestId('my-tasks-me')).toHaveValue(/.+/)
  await expect(s.page.getByTestId('my-tasks-show-done')).toHaveText('顯示已完成（1）')
})
