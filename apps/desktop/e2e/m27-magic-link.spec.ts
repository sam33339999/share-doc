import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, newAccount, settle, startSync, syncStatus } from './helpers'

// Magic link 登入：登出後在登入表單選「寄登入連結」，信裡的連結在瀏覽器按下按鈕，App 就登入了。

let relay: RunningRelay
let a: Launched
const mail = mkdtempSync(join(tmpdir(), 'sd-mail-'))
test.beforeEach(async () => {
  relay = await startRelay({ mailDir: mail })
  a = await launch()
})
test.afterEach(async () => {
  await a.app.close()
  cleanup(a.userData)
  await relay.stop()
  removeRelayData(relay.data)
})

test('用 email 連結登入', async () => {
  const me = newAccount('我')
  await createNote(a.page, '筆記', '內容')
  await settle(a.page)
  await startSync(a.page, relay.url, me)

  // 登出：同步停下來，同步設定裡出現登入表單
  await a.page.getByTestId('open-settings').click()
  await a.page.getByTestId('settings-nav-account').click()
  await a.page.getByTestId('settings-tab-profile').click()
  await a.page.getByTestId('settings-dialog').getByTestId('account-logout').click()
  await expect(syncStatus(a.page)).toHaveAttribute('data-state', 'error')
  await a.page.keyboard.press('Escape')
  await syncStatus(a.page).click()
  const form = a.page.getByTestId('sync-dialog').getByTestId('auth-form')
  await expect(form).toHaveAttribute('data-ready', 'true')
  await form.getByTestId('auth-email').fill(me.email)
  await form.getByTestId('auth-magic').click()
  await expect(form.getByTestId('auth-magic-sent')).toBeVisible()

  // 收信、在「瀏覽器」打開連結：GET 只顯示按鈕，按下（POST）才登入
  await expect.poll(() => readdirSync(mail).length, { timeout: 10_000 }).toBe(1)
  const eml = readFileSync(join(mail, readdirSync(mail)[0]!), 'utf8')
  const link = /(http:\/\/\S+\/login\/\S+)/.exec(eml)![1]!
  const page = await (await fetch(link)).text()
  expect(page).toContain('magic-approve')
  await expect(form.getByTestId('auth-magic-sent')).toBeVisible() // 還沒按
  const done = await (await fetch(link, { method: 'POST' })).text()
  expect(done).toContain('magic-done')

  await expect(a.page.getByTestId('sync-dialog').getByTestId('sync-account')).toContainText(me.email, { timeout: 10_000 })
  await a.page.keyboard.press('Escape')
  await expect(syncStatus(a.page)).toHaveAttribute('data-state', 'online')
})
