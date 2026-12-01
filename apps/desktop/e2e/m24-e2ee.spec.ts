import { readFileSync, readdirSync } from 'node:fs'
import { join as joinPath } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, newAccount, settle, signIn, startSync, syncStatus, treeItem } from './helpers'

// 端對端加密：擁有者設定帳號金鑰（恢復碼只顯示一次）、開啟加密；同一個帳號的新裝置用恢復碼還原後才看得到內容。
// Relay 的檔案裡沒有明文。

let relay: RunningRelay
let a: Launched
let b: Launched
test.beforeEach(async () => {
  relay = await startRelay()
  a = await launch()
  b = await launch()
})
test.afterEach(async () => {
  await a.app.close().catch(() => {})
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

test('設定金鑰、開啟加密；新裝置用恢復碼還原後同步；Relay 上沒有明文', async () => {
  test.setTimeout(120_000)
  const me = newAccount('我')
  await createNote(a.page, '秘密', '只有我們看得到')
  await settle(a.page)
  const room = await startSync(a.page, relay.url, me)

  // 設定帳號金鑰：恢復碼要勾「已經存好」才能關
  await syncStatus(a.page).click()
  const section = a.page.getByTestId('sync-dialog').getByTestId('e2ee-section')
  await expect(section).toHaveAttribute('data-e2ee', '0')
  await section.getByTestId('e2ee-setup').click()
  const recovery = a.page.getByTestId('e2ee-recovery-dialog')
  const code = (await recovery.getByTestId('e2ee-recovery-code').getAttribute('data-code'))!
  expect(code.split(' ')).toHaveLength(24)
  await expect(recovery.getByTestId('e2ee-recovery-done')).toBeDisabled()
  await recovery.getByTestId('e2ee-recovery-saved').click()
  await recovery.getByTestId('e2ee-recovery-done').click()
  await expect(recovery).toBeHidden()
  await expect(section.getByTestId('e2ee-fingerprint')).toBeVisible()

  // 開啟加密：要勾「我了解」
  await section.getByTestId('e2ee-enable').click()
  const enable = a.page.getByTestId('e2ee-enable-dialog')
  await expect(enable.getByTestId('e2ee-enable-confirm')).toBeDisabled()
  await enable.getByTestId('e2ee-enable-sure').click()
  await enable.getByTestId('e2ee-enable-confirm').click()
  await expect(enable).toBeHidden({ timeout: 20_000 })
  await expect(section).toHaveAttribute('data-e2ee', '1', { timeout: 20_000 })
  await expect(section.getByTestId('e2ee-on')).toBeVisible()
  await closeDialogs(a.page)
  await expect(syncStatus(a.page)).toHaveAttribute('data-state', 'online')

  // B：同一個帳號的新裝置加入 → 沒有金鑰 → 用恢復碼還原（打錯會提示）
  await b.page.getByTestId('workspace-switcher').click()
  await b.page.getByTestId('join-workspace').click()
  const join = b.page.getByTestId('join-dialog')
  await join.getByTestId('join-url').fill(relay.url)
  await signIn(join, me, 'login')
  await join.getByTestId('join-room-option').first().click()
  await join.getByTestId('join-name').fill('加密的工作區')
  await join.getByTestId('join-submit').click()
  await expect(join).toBeHidden()
  await expect(syncStatus(b.page)).toHaveAttribute('data-state', 'error')
  await syncStatus(b.page).click()
  const bSection = b.page.getByTestId('sync-dialog').getByTestId('e2ee-section')
  await expect(bSection.getByTestId('e2ee-locked')).toBeVisible()
  await bSection.getByTestId('e2ee-restore').click()
  const restore = b.page.getByTestId('e2ee-restore-dialog')
  const words = code.split(' ')
  await restore.getByTestId('e2ee-restore-input').fill([...words.slice(0, 23), words[0] === 'zoo' ? 'wrong' : 'zoo'].join(' '))
  await restore.getByTestId('e2ee-restore-submit').click()
  await expect(restore.getByTestId('e2ee-restore-error')).toBeVisible()
  await restore.getByTestId('e2ee-restore-input').fill(code.toUpperCase())
  await restore.getByTestId('e2ee-restore-submit').click()
  await expect(restore).toBeHidden()
  await expect(bSection).toHaveAttribute('data-e2ee', '1', { timeout: 20_000 })
  await closeDialogs(b.page)

  // 內容同步過來，雙向即時
  await treeItem(b.page, '秘密').click()
  await expect(editor(b.page)).toContainText('只有我們看得到')
  await editor(b.page).click()
  await b.page.keyboard.press('ControlOrMeta+End')
  await b.page.keyboard.type('（B 補充）')
  await treeItem(a.page, '秘密').click()
  await expect(editor(a.page)).toContainText('只有我們看得到（B 補充）')

  // Relay 的資料夾裡：明文的正本刪掉了，加密的檔案裡找不到內容
  await settle(a.page)
  // 明文的正本：Windows 上要等連線都斷開（檔案關掉）才刪得掉，Relay 會在背景重試
  await expect.poll(() => readdirSync(relay.data).includes(`${room}.db`), { timeout: 30_000 }).toBe(false)
  const files = readdirSync(relay.data)
  const bytes = Buffer.concat(files.filter((f) => f.startsWith(`${room}.e2ee.db`)).map((f) => readFileSync(joinPath(relay.data, f))))
  expect(bytes.length).toBeGreaterThan(0)
  for (const text of ['只有我們看得到', 'B 補充', '秘密']) expect(bytes.includes(Buffer.from(text))).toBe(false)
})

test('加密工作區的分享連結帶金鑰：擁有者的 App 關掉了，拿到連結的人設定好金鑰就看得到', async () => {
  test.setTimeout(120_000)
  const me = newAccount('擁有者')
  await createNote(a.page, '公開的一頁', '給訪客看的內容')
  await createNote(a.page, '私人筆記', '不給看')
  await settle(a.page)
  await startSync(a.page, relay.url, me)
  await syncStatus(a.page).click()
  const section = a.page.getByTestId('sync-dialog').getByTestId('e2ee-section')
  await section.getByTestId('e2ee-setup').click()
  const recovery = a.page.getByTestId('e2ee-recovery-dialog')
  await recovery.getByTestId('e2ee-recovery-saved').click()
  await recovery.getByTestId('e2ee-recovery-done').click()
  await section.getByTestId('e2ee-enable').click()
  await a.page.getByTestId('e2ee-enable-sure').click()
  await a.page.getByTestId('e2ee-enable-confirm').click()
  await expect(section).toHaveAttribute('data-e2ee', '1', { timeout: 20_000 })
  await closeDialogs(a.page)

  // 分享連結：網址裡有 #k=（連結金鑰）
  await treeItem(a.page, '公開的一頁').click()
  await a.page.getByTestId('share-button').click()
  const dlg = a.page.getByTestId('share-dialog')
  await expect(dlg.getByTestId('share-e2ee-hint')).toBeVisible()
  await dlg.getByTestId('share-link-role').selectOption('viewer')
  await dlg.getByTestId('share-link-create').click()
  const link = (await dlg.getByTestId('share-link').textContent())!
  expect(link).toMatch(/\/invite\/[^#]+#k=[A-Za-z0-9_-]{43}$/)
  await settle(a.page)
  await a.app.close() // 擁有者離線

  // B：用連結註冊加入 → 設定金鑰 → 用連結金鑰拿到那一頁
  await b.page.getByTestId('workspace-switcher').click()
  await b.page.getByTestId('join-workspace').click()
  const join = b.page.getByTestId('join-dialog')
  await join.getByTestId('join-url').fill(link)
  await expect(join.getByTestId('join-invite-info')).toBeVisible()
  await signIn(join, newAccount('訪客'), 'register')
  await join.getByTestId('join-submit').click()
  await expect(join).toBeHidden()
  await syncStatus(b.page).click()
  const bSection = b.page.getByTestId('sync-dialog').getByTestId('e2ee-section')
  await bSection.getByTestId('e2ee-setup').click()
  const bRecovery = b.page.getByTestId('e2ee-recovery-dialog')
  await bRecovery.getByTestId('e2ee-recovery-saved').click()
  await bRecovery.getByTestId('e2ee-recovery-done').click()
  await expect(bSection).toHaveAttribute('data-e2ee', '1', { timeout: 20_000 })
  await closeDialogs(b.page)
  await treeItem(b.page, '公開的一頁').click()
  await expect(editor(b.page)).toContainText('給訪客看的內容')
  await expect(treeItem(b.page, '私人筆記')).toHaveCount(0)
})

test('新裝置不用恢復碼：舊裝置看到一樣的驗證碼，按核准', async () => {
  test.setTimeout(120_000)
  const me = newAccount('我')
  await createNote(a.page, '筆記', '兩台裝置都要看得到')
  await settle(a.page)
  await startSync(a.page, relay.url, me)
  await syncStatus(a.page).click()
  const section = a.page.getByTestId('sync-dialog').getByTestId('e2ee-section')
  await section.getByTestId('e2ee-setup').click()
  const recovery = a.page.getByTestId('e2ee-recovery-dialog')
  await recovery.getByTestId('e2ee-recovery-saved').click()
  await recovery.getByTestId('e2ee-recovery-done').click()
  await section.getByTestId('e2ee-enable').click()
  await a.page.getByTestId('e2ee-enable-sure').click()
  await a.page.getByTestId('e2ee-enable-confirm').click()
  await expect(section).toHaveAttribute('data-e2ee', '1', { timeout: 20_000 })
  await closeDialogs(a.page)

  // B：同一個帳號的新裝置，要求核准
  await b.page.getByTestId('workspace-switcher').click()
  await b.page.getByTestId('join-workspace').click()
  const join = b.page.getByTestId('join-dialog')
  await join.getByTestId('join-url').fill(relay.url)
  await signIn(join, me, 'login')
  await join.getByTestId('join-room-option').first().click()
  await join.getByTestId('join-name').fill('新裝置')
  await join.getByTestId('join-submit').click()
  await expect(join).toBeHidden()
  await syncStatus(b.page).click()
  await b.page.getByTestId('sync-dialog').getByTestId('e2ee-request-device').click()
  const code = (await b.page.getByTestId('e2ee-device-my-code').textContent())!
  expect(code).toMatch(/^\d{6}$/)

  // A：同步設定裡出現同一個號碼，核准
  await syncStatus(a.page).click()
  const req = a.page.getByTestId('e2ee-device-request')
  await expect(req.getByTestId('e2ee-device-code')).toHaveText(code, { timeout: 10_000 })
  await req.getByTestId('e2ee-device-approve').click()
  await expect(req).toHaveCount(0, { timeout: 10_000 })

  // B：自動拿到金鑰、連上
  await expect(b.page.getByTestId('e2ee-device-dialog')).toBeHidden({ timeout: 15_000 })
  await expect(b.page.getByTestId('sync-dialog').getByTestId('e2ee-section')).toHaveAttribute('data-e2ee', '1', { timeout: 20_000 })
  await closeDialogs(b.page)
  await treeItem(b.page, '筆記').click()
  await expect(editor(b.page)).toContainText('兩台裝置都要看得到')
})
