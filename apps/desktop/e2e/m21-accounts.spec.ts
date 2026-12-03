import { expect, test, type Page } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, joinWithInvite, newAccount, settle, signIn, startSync, syncStatus, treeItem } from './helpers'

// 帳號和權限：擁有者用邀請連結找人加入（對方直接用連結註冊），viewer 只能檢視，
// 改權限、移除成員即時生效；設定頁建立個人存取 token；登出後要重新登入才會同步。

/** 把開著的對話框都關掉（成員對話框開在同步對話框上面）。 */
async function closeDialogs(page: Page) {
  for (let i = 0; i < 5 && (await page.getByRole('dialog').count()) > 0; i++) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(150)
  }
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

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

test('邀請連結註冊成 viewer → 只能檢視；改成 editor 立刻能寫；移除後斷線', async () => {
  test.setTimeout(120_000)
  const owner = newAccount('擁有者')
  await createNote(a.page, '公告', '大家好')
  await a.page.getByTestId('new-database').click()
  await a.page.getByTestId('note-title').fill('任務')
  await a.page.getByTestId('new-row').click()
  await a.page.getByTestId('row-page').getByTestId('row-title').fill('第一件事')
  await a.page.keyboard.press('Escape')
  await settle(a.page)
  await startSync(a.page, relay.url, owner)
  await expect(syncStatus(a.page)).toHaveAttribute('data-role', 'owner')

  // 成員：產生 viewer 的邀請連結
  await syncStatus(a.page).click()
  await a.page.getByTestId('open-members').click()
  const members = a.page.getByTestId('members-dialog')
  await expect(members.getByTestId('member-row')).toHaveCount(1)
  await members.getByTestId('invite-role').selectOption('viewer')
  await members.getByTestId('invite-create').click()
  const link = (await members.getByTestId('invite-link').textContent())!
  expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/invite\/.+/)
  await closeDialogs(a.page)

  // B 沒有帳號：用邀請連結註冊並加入
  const guest = newAccount('來賓')
  await joinWithInvite(b.page, link, guest)
  await expect(syncStatus(b.page)).toHaveAttribute('data-role', 'viewer')
  await expect(b.page.getByTestId('read-only-banner')).toBeVisible()
  await treeItem(b.page, '公告').click()
  await expect(editor(b.page)).toContainText('大家好')
  // 只能檢視：編輯器、標題、新增按鈕、資料庫都不能改
  await expect(editor(b.page)).toHaveAttribute('contenteditable', 'false')
  await expect(b.page.getByTestId('note-title')).toHaveAttribute('readonly', '')
  await expect(b.page.getByTestId('new-note')).toHaveCount(0)
  await treeItem(b.page, '任務').click()
  const db = b.page.getByTestId('database-page')
  await expect(db).toHaveAttribute('data-readonly', 'true')
  await expect(db.getByTestId('title-text')).toHaveText('第一件事')
  await expect(db.getByTestId('new-row')).toHaveCount(0)
  await expect(db.getByTestId('add-prop')).toHaveCount(0)

  // 擁有者看得到 B，把他改成 editor：B 立刻能寫
  await syncStatus(a.page).click()
  await a.page.getByTestId('open-members').click()
  const guestRow = members.getByTestId('member-row').filter({ hasText: guest.email })
  await expect(guestRow).toBeVisible()
  await guestRow.getByTestId('member-role').selectOption('editor')
  await expect(syncStatus(b.page)).toHaveAttribute('data-role', 'editor')
  await expect(b.page.getByTestId('read-only-banner')).toBeHidden()
  await treeItem(b.page, '公告').click()
  await expect(editor(b.page)).toHaveAttribute('contenteditable', 'true')
  await editor(b.page).click()
  await b.page.keyboard.press('ControlOrMeta+End')
  await b.page.keyboard.type('，來賓補充')
  await closeDialogs(a.page)
  await treeItem(a.page, '公告').click()
  await expect(editor(a.page)).toContainText('大家好，來賓補充')

  // 移除 B：B 的同步停在「不是成員」
  await syncStatus(a.page).click()
  await a.page.getByTestId('open-members').click()
  await guestRow.getByTestId('member-remove').click()
  await expect(guestRow).toHaveCount(0)
  await expect(syncStatus(b.page)).toHaveAttribute('data-state', 'error')
})

test('設定頁：建立和撤銷個人存取 token；登出後要重新登入才會同步', async () => {
  const me = newAccount('我')
  await startSync(a.page, relay.url, me)

  await a.page.getByTestId('open-settings').click()
  const settings = a.page.getByTestId('settings-dialog')
  await settings.getByTestId('settings-nav-account').click()
  await settings.getByTestId('settings-tab-profile').click()
  await expect(settings.getByTestId('account-email')).toHaveText(me.email)
  await settings.getByTestId('settings-tab-tokens').click()
  await settings.getByTestId('token-label').fill('Claude MCP')
  await settings.getByTestId('token-create').click()
  await expect(settings.getByTestId('token-value')).toHaveText(/^sd_/)
  await expect(settings.getByTestId('token-row')).toHaveCount(1)
  await settings.getByTestId('token-revoke').click()
  await expect(settings.getByTestId('token-row')).toHaveCount(0)

  // 登出：同步停下來，同步對話框要求登入；登入後自動恢復
  await settings.getByTestId('settings-tab-profile').click()
  await settings.getByTestId('account-logout').click()
  await expect(syncStatus(a.page)).toHaveAttribute('data-state', 'error')
  await a.page.keyboard.press('Escape')
  await syncStatus(a.page).click()
  const dlg = a.page.getByTestId('sync-dialog')
  await signIn(dlg, me, 'login')
  await expect(syncStatus(a.page)).toHaveAttribute('data-state', 'online')
  await expect(dlg.getByTestId('sync-account')).toContainText(me.email)
})
