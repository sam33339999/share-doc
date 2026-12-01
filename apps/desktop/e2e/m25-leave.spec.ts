import { expect, test } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, joinWithInvite, newAccount, settle, startSync, syncStatus, treeItem } from './helpers'

// 退出工作區：唯一的擁有者不能退出；成員退出後停止同步（可以選擇留下本機的副本）；沒同步的工作區可以直接刪掉。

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

async function closeDialogs(page: Launched['page']) {
  for (let i = 0; i < 5 && (await page.getByRole('dialog').count()) > 0; i++) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(150)
  }
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

const openLeave = async (page: Launched['page'], testId: string) => {
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId(testId).click()
  return page.getByTestId('leave-dialog')
}

test('退出和刪除工作區', async () => {
  test.setTimeout(120_000)
  const owner = newAccount('擁有者')
  await createNote(a.page, '公告', '大家好')
  await settle(a.page)
  await startSync(a.page, relay.url, owner)

  // 唯一的擁有者：退出被擋下
  let dlg = await openLeave(a.page, 'leave-workspace')
  await dlg.getByTestId('leave-confirm').click()
  await expect(dlg.getByTestId('leave-error')).toContainText('唯一的擁有者')
  await closeDialogs(a.page)

  // B 用邀請加入，再退出（留下本機的副本）
  await syncStatus(a.page).click()
  await a.page.getByTestId('open-members').click()
  const members = a.page.getByTestId('members-dialog')
  await members.getByTestId('invite-create').click()
  const link = (await members.getByTestId('invite-link').textContent())!
  await closeDialogs(a.page)
  await joinWithInvite(b.page, link, newAccount('成員'))
  await treeItem(b.page, '公告').click()
  dlg = await openLeave(b.page, 'leave-workspace')
  await dlg.getByTestId('leave-confirm').click()
  await expect(dlg).toBeHidden()
  await expect(syncStatus(b.page)).toHaveAttribute('data-state', 'off')
  await expect(treeItem(b.page, '公告')).toBeVisible() // 副本還在
  await syncStatus(a.page).click()
  await a.page.getByTestId('open-members').click()
  await expect(members.getByTestId('member-row')).toHaveCount(1)

  // 沒有同步了：選單變成「刪除」，刪掉後切到別的工作區
  await b.page.getByTestId('workspace-switcher').click()
  await expect(b.page.getByRole('menuitemradio')).toHaveCount(2) // 原本的預設工作區 + 加入的
  await b.page.getByTestId('delete-workspace').click()
  dlg = b.page.getByTestId('leave-dialog')
  await dlg.getByTestId('leave-confirm').click()
  await expect(dlg).toBeHidden()
  await expect(treeItem(b.page, '公告')).toBeHidden() // 切到另一個工作區
  await b.page.getByTestId('workspace-switcher').click()
  await expect(b.page.getByRole('menuitemradio')).toHaveCount(1)
})
