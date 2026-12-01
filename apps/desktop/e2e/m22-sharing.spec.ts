import { expect, test, type Page } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, joinWithInvite, newAccount, settle, startSync, syncStatus, treeItem } from './helpers'

// 單篇分享：擁有者用分享連結讓新的人註冊成訪客，訪客只看得到那一頁；
// 再從檔案樹把資料庫分享給他（可編輯），他可以新增資料列；收回後側欄跟著變。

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

const sidebarTitles = (page: Page) => page.locator('[data-testid="tree-item"] .sd-tree-title')

test('分享連結讓訪客只看到那一頁；分享資料庫給訪客編輯；收回後側欄跟著變', async () => {
  test.setTimeout(120_000)
  const owner = newAccount('擁有者')
  await createNote(a.page, '公開', '給大家看的')
  await createNote(a.page, '內部', '不能外流')
  await a.page.getByTestId('new-database').click()
  await a.page.getByTestId('note-title').fill('任務')
  await a.page.getByTestId('new-row').click()
  await a.page.getByTestId('row-page').getByTestId('row-title').fill('第一件事')
  await a.page.keyboard.press('Escape')
  await settle(a.page)
  await startSync(a.page, relay.url, owner)

  // 打開「公開」→ 分享 → 只能檢視的分享連結
  await treeItem(a.page, '公開').click()
  await a.page.getByTestId('share-button').click()
  const dlg = a.page.getByTestId('share-dialog')
  await expect(dlg.getByTestId('share-link-state')).toContainText('沒有開啟')
  await dlg.getByTestId('share-link-role').selectOption('viewer')
  await dlg.getByTestId('share-link-create').click()
  const link = (await dlg.getByTestId('share-link').textContent())!
  await expect(dlg.getByTestId('share-link-state')).toContainText('開啟中')
  await closeDialogs(a.page)

  // B 用分享連結註冊：訪客，側欄只有「公開」
  const guest = newAccount('訪客')
  await joinWithInvite(b.page, link, guest)
  await expect(b.page.getByTestId('join-dialog')).toBeHidden()
  await expect(sidebarTitles(b.page)).toHaveText(['公開'])
  await treeItem(b.page, '公開').click()
  await expect(editor(b.page)).toContainText('給大家看的')
  await expect(editor(b.page)).toHaveAttribute('contenteditable', 'false')
  await expect(b.page.getByTestId('read-only-banner')).toBeVisible()
  await expect(b.page.getByTestId('note-title')).toHaveAttribute('readonly', '')
  await expect(b.page.getByTestId('new-note')).toHaveCount(0)
  await expect(b.page.getByTestId('share-button')).toHaveCount(0)

  // 擁有者從檔案樹的右鍵選單把「任務」分享給 B（可編輯）：B 的側欄多了它，可以新增資料列
  await treeItem(a.page, '任務').click({ button: 'right' })
  await a.page.getByTestId('tree-share').click()
  await dlg.getByTestId('share-email').fill(guest.email)
  await dlg.getByTestId('share-role').selectOption('editor')
  await dlg.getByTestId('share-add').click()
  await expect(dlg.getByTestId('share-row')).toHaveCount(1)
  await closeDialogs(a.page)
  await expect(sidebarTitles(b.page)).toHaveText(['公開', '任務'])
  await treeItem(b.page, '任務').click()
  const db = b.page.getByTestId('database-page')
  await expect(db).not.toHaveAttribute('data-readonly', 'true')
  await expect(b.page.getByTestId('read-only-banner')).toBeHidden()
  await db.getByTestId('new-row').click()
  await b.page.getByTestId('row-page').getByTestId('row-title').fill('訪客加的')
  await b.page.keyboard.press('Escape')
  await treeItem(a.page, '任務').click()
  await expect(a.page.getByTestId('database-page').getByTestId('title-input')).toHaveCount(2)
  await expect(a.page.getByTestId('database-page').getByTestId('title-input').nth(1)).toHaveValue('訪客加的')

  // 收回「任務」：B 的側欄只剩「公開」，同步還在
  await treeItem(a.page, '任務').click({ button: 'right' })
  await a.page.getByTestId('tree-share').click()
  await dlg.getByTestId('share-remove').click()
  await expect(dlg.getByTestId('share-row')).toHaveCount(0)
  await closeDialogs(a.page)
  await expect(sidebarTitles(b.page)).toHaveText(['公開'])
  await expect(syncStatus(b.page)).toHaveAttribute('data-state', 'online')
})
