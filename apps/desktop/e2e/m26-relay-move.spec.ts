import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, joinRoom, newAccount, settle, signIn, startSync, syncStatus, treeItem } from './helpers'

// Relay 上的備份和搬家：擁有者下載備份；整個工作區搬到另一台 Relay，同步跟著換過去，成員在新的 Relay 看得到。

let r1: RunningRelay
let r2: RunningRelay
let a: Launched
let b: Launched
const downloads = mkdtempSync(join(tmpdir(), 'sd-dl-'))
test.beforeEach(async () => {
  r1 = await startRelay()
  r2 = await startRelay()
  a = await launch(undefined, { SD_TEST_DOWNLOAD_DIR: downloads })
  b = await launch()
})
test.afterEach(async () => {
  await a.app.close()
  await b.app.close()
  cleanup(a.userData)
  cleanup(b.userData)
  for (const r of [r1, r2]) {
    await r.stop()
    removeRelayData(r.data)
  }
})

test('下載 Relay 上的備份、搬到另一台 Relay', async () => {
  test.setTimeout(120_000)
  const me = newAccount('擁有者')
  await createNote(a.page, '搬家的筆記', '新家也要有')
  await settle(a.page)
  await startSync(a.page, r1.url, me)

  // 下載備份
  await syncStatus(a.page).click()
  const dlg = a.page.getByTestId('sync-dialog')
  await dlg.getByTestId('relay-backup-download').click()
  await expect.poll(() => readdirSync(downloads).filter((f) => f.endsWith('.sdbackup')).length, { timeout: 15_000 }).toBe(1)
  const file = join(downloads, readdirSync(downloads).find((f) => f.endsWith('.sdbackup'))!)
  await expect.poll(() => existsSync(file) && readFileSync(file).subarray(0, 15).toString()).toBe('SQLite format 3')

  // 搬到 r2（在對話框裡註冊新 Relay 的帳號）
  await dlg.getByTestId('relay-move').click()
  const move = a.page.getByTestId('relay-move-dialog')
  await move.getByTestId('relay-move-url').fill(r2.url)
  await signIn(move, me, 'register')
  await move.getByTestId('relay-move-confirm').click()
  await expect(move).toBeHidden({ timeout: 20_000 })
  await expect(dlg.getByText(r2.url)).toBeVisible()
  await a.page.keyboard.press('Escape')
  await expect(syncStatus(a.page)).toHaveAttribute('data-state', 'online')

  // 同一個帳號的另一台裝置從新的 Relay 加入
  await joinRoom(b.page, r2.url, me, '新家')
  await treeItem(b.page, '搬家的筆記').click()
  await expect(editor(b.page)).toContainText('新家也要有')
})
