import { expect, test, type Page } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, joinWithInvite, newAccount, settle, startSync, syncStatus, treeItem } from './helpers'

// 通知：留言裡 @ 提到成員、回覆別人參與過的討論串時，對方側欄的通知按鈕出現未讀數量；
// 點一則打開那一頁和那個討論串，標成已讀。通知跟著工作區同步（兩個帳號、兩個 App）。

let relay: RunningRelay
let a: Launched
let b: Launched
test.beforeEach(async () => {
  relay = await startRelay()
  a = await launch()
  b = await launch()
})
test.afterEach(async () => {
  await a.app.close()
  await b.app.close()
  cleanup(a.userData)
  cleanup(b.userData)
  await relay.stop()
  removeRelayData(relay.data)
})

async function closeDialogs(page: Page) {
  for (let i = 0; i < 5 && (await page.getByRole('dialog').count()) > 0; i++) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(150)
  }
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

/** 選取編輯器裡那一行的文字。 */
async function selectLine(page: Page, text: string) {
  await editor(page).locator('.cm-line', { hasText: text }).first().click()
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+Home')
}

test('通知：@ 提到成員、回覆參與過的討論；點通知打開那一頁和討論串', async () => {
  test.setTimeout(120_000)
  const owner = newAccount('王小明')
  await createNote(a.page, '提案', '預算是三百萬。')
  await createNote(a.page, '其他')
  await settle(a.page)
  await startSync(a.page, relay.url, owner)

  // 邀請 B（可以編輯）
  await syncStatus(a.page).click()
  await a.page.getByTestId('open-members').click()
  const members = a.page.getByTestId('members-dialog')
  await members.getByTestId('invite-role').selectOption('editor')
  await members.getByTestId('invite-create').click()
  const link = (await members.getByTestId('invite-link').textContent())!
  await closeDialogs(a.page)
  await joinWithInvite(b.page, link, newAccount('李大華'))

  // A 一開始沒有通知
  await expect(a.page.getByTestId('notifications-button')).toBeVisible()
  await expect(a.page.getByTestId('notifications-unread')).toHaveCount(0)

  // B 留言，@ 提到 A（打 @ 跳出成員清單）
  await treeItem(b.page, '提案').click()
  await expect(editor(b.page)).toContainText('預算是三百萬。')
  await selectLine(b.page, '預算是三百萬。')
  await b.page.getByTestId('toolbar-comment').click()
  await expect(b.page.getByTestId('comment-new-input')).toBeFocused()
  await b.page.keyboard.type('@王')
  await expect(b.page.getByTestId('mention-option')).toHaveText([/王小明/])
  await b.page.keyboard.press('Enter')
  await b.page.keyboard.type('請看預算')
  await expect(b.page.getByTestId('comment-new-input')).toHaveValue('@王小明 請看預算')
  await b.page.keyboard.press('ControlOrMeta+Enter')
  await expect(b.page.getByTestId('comment-thread').getByTestId('comment-mention')).toHaveText('@王小明')

  // A 收到通知；點了打開「提案」和那個討論串
  await expect(a.page.getByTestId('notifications-unread')).toHaveText('1', { timeout: 15_000 })
  await a.page.getByTestId('notifications-button').click()
  const n = a.page.getByTestId('notification')
  await expect(n).toHaveCount(1)
  await expect(n).toHaveAttribute('data-reason', 'mention')
  await expect(n).toContainText('李大華 在「提案」提到你')
  await expect(n.getByTestId('notification-excerpt')).toHaveText('@王小明 請看預算')
  await n.click()
  await expect(a.page.getByTestId('note-title')).toHaveValue('提案')
  const thread = a.page.getByTestId('comments-panel').getByTestId('comment-thread')
  await expect(thread).toHaveAttribute('data-focused', 'true')
  await expect(a.page.getByTestId('notifications-unread')).toHaveCount(0)

  // A 回覆：B 參與過這個討論串，收到通知
  await thread.getByTestId('comment-reply-input').fill('來自去年的結餘')
  await thread.getByTestId('comment-reply-send').click()
  await expect(b.page.getByTestId('notifications-unread')).toHaveText('1', { timeout: 15_000 })
  await b.page.getByTestId('notifications-button').click()
  await expect(b.page.getByTestId('notification')).toHaveAttribute('data-reason', 'reply')
  await expect(b.page.getByTestId('notification')).toContainText('王小明 回覆了「提案」裡你參與的討論')
  // 全部標成已讀
  await b.page.getByTestId('notifications-read-all').click()
  await expect(b.page.getByTestId('notifications-unread')).toHaveCount(0)
  await expect(b.page.getByTestId('notification')).toHaveAttribute('data-read', 'true')
})

test('指派：人員欄位從成員清單選人，對方收到通知，點了打開那一列；我的任務列出它', async () => {
  test.setTimeout(120_000)
  const owner = newAccount('王小明')
  await createNote(a.page, '其他')
  await settle(a.page)
  await startSync(a.page, relay.url, owner)
  await syncStatus(a.page).click()
  await a.page.getByTestId('open-members').click()
  const members = a.page.getByTestId('members-dialog')
  await members.getByTestId('invite-role').selectOption('editor')
  await members.getByTestId('invite-create').click()
  const link = (await members.getByTestId('invite-link').textContent())!
  await closeDialogs(a.page)
  await joinWithInvite(b.page, link, newAccount('李大華'))

  // A 建資料庫、人員欄位，從「工作區成員」選李大華（新增人員並連到他的帳號）
  const page = a.page
  await page.getByTestId('new-database').click()
  await page.getByTestId('note-title').fill('任務')
  await page.getByTestId('add-prop').click()
  const dlg = page.getByTestId('property-dialog')
  await dlg.getByTestId('prop-name').fill('負責人')
  await dlg.getByTestId('prop-type').click()
  await page.getByRole('option', { name: '人員', exact: true }).click()
  await dlg.getByTestId('prop-save').click()
  await page.getByTestId('new-row').click()
  await page.getByTestId('row-page').getByTestId('row-title').fill('寫報告')
  await page.keyboard.press('Escape')
  const row = page.getByTestId('table-row').filter({ has: page.locator('[data-testid="title-input"][value="寫報告"]') })
  await row.getByRole('cell').nth(1).locator('button').first().click()
  await expect(page.getByTestId('person-member')).toHaveText(['李大華', '王小明'], { timeout: 15_000 })
  await page.getByTestId('person-member').filter({ hasText: '李大華' }).click()
  await page.keyboard.press('Escape')
  await expect(row.getByTestId('person-name')).toHaveText(['李大華'])

  // B 收到通知；點了打開那一列
  await expect(b.page.getByTestId('notifications-unread')).toHaveText('1', { timeout: 15_000 })
  await b.page.getByTestId('notifications-button').click()
  const n = b.page.getByTestId('notification')
  await expect(n).toHaveAttribute('data-reason', 'assign')
  await expect(n).toContainText('王小明 在「任務/寫報告」的「負責人」指派給你')
  await n.click()
  await expect(b.page.getByTestId('row-page').getByTestId('row-title')).toHaveValue('寫報告')
  await b.page.keyboard.press('Escape')

  // B 的我的任務：人員已經連到他的帳號，不用選就列出
  await b.page.getByTestId('open-my-tasks').click()
  await expect(b.page.getByTestId('my-task-title')).toHaveText(['寫報告'])
  await expect(b.page.getByTestId('my-tasks-me').locator('option:checked')).toHaveText('李大華')
})
