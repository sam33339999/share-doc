import { expect, test, type Locator, type Page } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'

// Web 版透過 sd-relay 同步：兩個獨立的瀏覽器 context（各自的 IndexedDB，等同兩台裝置）。

let relay: RunningRelay
test.beforeEach(async () => {
  relay = await startRelay()
})
test.afterEach(async () => {
  await relay.stop()
  removeRelayData(relay.data)
})

const editor = (page: Page) => page.locator('[data-testid="markdown-editor"] .cm-content')
const treeItem = (page: Page, title: string) =>
  page.locator('[data-testid="tree-item"]').filter({ has: page.locator('.sd-tree-title', { hasText: new RegExp(`^${title}$`) }) })
const status = (page: Page) => page.getByTestId('sync-status')
/**
 * 標題按 Enter 之後等編輯器真的拿到焦點再打字：WebKit 把游標移進編輯器的時間可能晚於自動化工具送出的第一個字，
 * 第一個字會跑到最後面（真人不可能在按 Enter 後一毫秒內打字）。
 */
async function focusedEditor(page: Page) {
  await expect(editor(page)).toBeFocused()
  await page.waitForTimeout(100)
}

// Relay 要登入：兩個瀏覽器用同一個帳號（同一個人的兩台裝置）
let seq = 0
const newAccount = (name: string) => ({ email: `w${Date.now()}-${seq++}@example.com`, password: 'password1', name })
type Account = ReturnType<typeof newAccount>

async function signIn(scope: Locator, account: Account, mode: 'login' | 'register') {
  const form = scope.getByTestId('auth-form')
  // 等 Relay 的資訊回來（還沒有帳號時表單固定是「建立管理員帳號」）才看模式
  await expect(form).toHaveAttribute('data-ready', 'true')
  if ((await form.getAttribute('data-mode')) !== mode) await form.getByTestId('auth-switch').click()
  await expect(form).toHaveAttribute('data-mode', mode)
  await form.getByTestId('auth-email').fill(account.email)
  await form.getByTestId('auth-password').fill(account.password)
  if (mode === 'register') await form.getByTestId('auth-name').fill(account.name)
  await form.getByTestId('auth-submit').click()
  await expect(form).toBeHidden()
}

/** 註冊後開始同步。 */
async function startSync(page: Page, account: Account) {
  await status(page).click()
  const dlg = page.getByTestId('sync-dialog')
  // 預設位址連不上（CI 上沒有 127.0.0.1:8787）：顯示錯誤、沒有表單；換成真正的位址後錯誤要清掉
  await dlg.getByTestId('sync-url').fill('ws://127.0.0.1:1/sync')
  await expect(dlg.getByTestId('auth-error')).toBeVisible()
  await expect(dlg.getByTestId('auth-form')).toHaveAttribute('data-ready', 'false')
  await dlg.getByTestId('sync-url').fill(relay.url)
  await expect(dlg.getByTestId('auth-error')).toBeHidden()
  await signIn(dlg, account, 'register')
  await dlg.getByTestId('sync-start').click()
  await expect(dlg.getByTestId('sync-room')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(status(page)).toHaveAttribute('data-state', 'online')
}

/** 登入同一個帳號，加入它的工作區。 */
async function join(page: Page, account: Account) {
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('join-workspace').click()
  const dlg = page.getByTestId('join-dialog')
  await dlg.getByTestId('join-url').fill(relay.url)
  await signIn(dlg, account, 'login')
  await dlg.getByTestId('join-room-option').first().click()
  await dlg.getByTestId('join-name').fill('加入')
  await dlg.getByTestId('join-submit').click()
  await expect(status(page)).toHaveAttribute('data-state', 'online')
}

test('兩個瀏覽器透過 Relay 即時同步，重新整理後還在', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const a = await ctxA.newPage()
  const b = await ctxB.newPage()
  await a.goto('/')
  await b.goto('/')

  // A 建立筆記並開始同步
  await a.getByTestId('new-note').click()
  await a.getByTestId('note-title').fill('網頁共筆')
  await a.getByTestId('note-title').press('Enter')
  await focusedEditor(a)
  await a.keyboard.type('A 的內容')
  const me = newAccount('網頁使用者')
  await startSync(a, me)

  // B 加入
  await join(b, me)
  await treeItem(b, '網頁共筆').click()
  await expect(editor(b)).toContainText('A 的內容')

  // 即時
  await editor(b).click()
  await b.keyboard.press('ControlOrMeta+End')
  await b.keyboard.type(' + B')
  await expect(editor(a)).toContainText('A 的內容 + B')

  // 圖片：A 放進一張，B 透過 Relay 的 HTTP 下載（正式建置的 CSP 要允許）
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const violations: string[] = []
  b.on('console', (m) => /Content Security Policy|Content-Security-Policy/i.test(m.text()) && violations.push(m.text()))
  await editor(a).click()
  await a.keyboard.press('ControlOrMeta+End')
  await a.keyboard.press('Enter')
  await editor(a).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'p.png', { type: 'image/png' }))
    // Firefox 不接受用程式建立帶 clipboardData 的 paste 事件，改用拖放（同一條上傳路徑）
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  }, png)
  await expect(editor(a)).toContainText(/blob:[0-9a-f]{64}/)
  await a.keyboard.press('Enter')
  await a.keyboard.type('圖後')
  await expect(editor(b)).toContainText('圖後')
  await expect.poll(() => b.locator('.cm-sd-image img').evaluate((i: HTMLImageElement) => i.naturalWidth), { timeout: 15_000 }).toBe(1)
  expect(violations).toEqual([])

  // B 重新整理：遠端收到的內容已經存進 IndexedDB，而且會自動重新連線
  await b.waitForTimeout(300)
  await b.reload()
  await expect(status(b)).toHaveAttribute('data-state', 'online')
  await expect(editor(b)).toContainText('A 的內容 + B')

  await ctxA.close()
  await ctxB.close()
})

test('共編游標：兩個瀏覽器打開同一篇，看得到對方的頭像、游標和選取範圍', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const a = await ctxA.newPage()
  const b = await ctxB.newPage()
  await a.goto('/')
  await b.goto('/')

  await a.getByTestId('open-settings').click()
  await a.getByTestId('settings-nav-personal').click()
  await a.getByTestId('settings-tab-identity').click()
  await a.getByTestId('settings-display-name').fill('Alice')
  await a.keyboard.press('Escape')
  await a.getByTestId('new-note').click()
  await a.getByTestId('note-title').fill('一起寫')
  await a.getByTestId('note-title').press('Enter')
  // WebKit：新筆記的編輯器剛打開時一口氣打完，換行後的第一個字偶爾會跑到行尾；分開打、先確認自己的內容
  await focusedEditor(a)
  await a.keyboard.type('第一行')
  await a.keyboard.press('Enter')
  await a.waitForTimeout(100)
  await a.keyboard.type('第二行')
  await expect(editor(a)).toContainText('第一行第二行')
  const me = newAccount('帳號名稱')
  await startSync(a, me)
  await join(b, me)
  await treeItem(b, '一起寫').click()
  await expect(editor(b)).toContainText('第二行')

  await expect(b.getByTestId('presence-user')).toHaveAttribute('title', 'Alice')
  // B 沒有設定名稱：用 Relay 帳號的名稱
  await expect(a.getByTestId('presence-user')).toHaveAttribute('title', '帳號名稱')

  await editor(a).click()
  await a.keyboard.press('ControlOrMeta+End')
  await a.keyboard.press('Shift+Home')
  await expect(b.locator('.cm-ySelectionInfo')).toHaveText('Alice')
  await expect(b.locator('.cm-ySelection')).toContainText('第二行')

  // B 去別篇：A 那邊的頭像馬上消失（不是等 30 秒逾時）
  await b.getByTestId('new-note').click()
  await expect(a.getByTestId('presence-user')).toHaveCount(0)
  await ctxA.close()
  await ctxB.close()
})

test('端對端加密：設定金鑰、開啟加密、圖片；重新整理後金鑰還在（WebCrypto + IndexedDB）；另一個瀏覽器用恢復碼還原', async ({ browser }) => {
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const a = await ctxA.newPage()
  const b = await ctxB.newPage()
  await a.goto('/')
  await b.goto('/')
  await a.getByTestId('new-note').click()
  await a.getByTestId('note-title').fill('加密筆記')
  await a.getByTestId('note-title').press('Enter')
  await focusedEditor(a)
  await a.keyboard.type('網頁的秘密')
  const me = newAccount('加密使用者')
  await startSync(a, me)

  // 設定金鑰、開啟加密
  await status(a).click()
  const section = a.getByTestId('sync-dialog').getByTestId('e2ee-section')
  await section.getByTestId('e2ee-setup').click()
  const recovery = a.getByTestId('e2ee-recovery-dialog')
  const code = (await recovery.getByTestId('e2ee-recovery-code').getAttribute('data-code'))!
  await recovery.getByTestId('e2ee-recovery-saved').click()
  await recovery.getByTestId('e2ee-recovery-done').click()
  await section.getByTestId('e2ee-enable').click()
  const enable = a.getByTestId('e2ee-enable-dialog')
  await enable.getByTestId('e2ee-enable-sure').click()
  await enable.getByTestId('e2ee-enable-confirm').click()
  await expect(section).toHaveAttribute('data-e2ee', '1', { timeout: 20_000 })
  // 開啟加密後會重新連線，對話框跟著重畫：Esc 偶爾沒有關掉（CI 的 WebKit），關到沒有對話框為止
  for (let i = 0; i < 5 && (await a.getByRole('dialog').count()) > 0; i++) {
    await a.keyboard.press('Escape')
    await a.waitForTimeout(150)
  }
  await expect(a.getByRole('dialog')).toHaveCount(0)

  // 加密之後貼的圖片
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  await editor(a).click()
  await a.keyboard.press('ControlOrMeta+End')
  await a.keyboard.press('Enter')
  await editor(a).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'p.png', { type: 'image/png' }))
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  }, png)
  await expect(editor(a)).toContainText(/blob:[0-9a-f]{64}/)

  // 重新整理：金鑰還在，自動用加密的方式連上
  await a.waitForTimeout(300)
  await a.reload()
  await expect(status(a)).toHaveAttribute('data-state', 'online')
  await status(a).click()
  await expect(a.getByTestId('sync-dialog').getByTestId('e2ee-section')).toHaveAttribute('data-e2ee', '1')
  await a.keyboard.press('Escape')

  // B：同一個帳號的另一個瀏覽器，用恢復碼還原
  await b.getByTestId('workspace-switcher').click()
  await b.getByTestId('join-workspace').click()
  const dlg = b.getByTestId('join-dialog')
  await dlg.getByTestId('join-url').fill(relay.url)
  await signIn(dlg, me, 'login')
  await dlg.getByTestId('join-room-option').first().click()
  await dlg.getByTestId('join-name').fill('加入')
  await dlg.getByTestId('join-submit').click()
  await expect(status(b)).toHaveAttribute('data-state', 'error')
  await status(b).click()
  const bSection = b.getByTestId('sync-dialog').getByTestId('e2ee-section')
  await bSection.getByTestId('e2ee-restore').click()
  await b.getByTestId('e2ee-restore-input').fill(code)
  await b.getByTestId('e2ee-restore-submit').click()
  await expect(bSection).toHaveAttribute('data-e2ee', '1', { timeout: 20_000 })
  // 還原的對話框疊在同步設定上面：都關掉
  for (let i = 0; i < 5 && (await b.getByRole('dialog').count()) > 0; i++) {
    await b.keyboard.press('Escape')
    await b.waitForTimeout(150)
  }
  await expect(b.getByRole('dialog')).toHaveCount(0)
  await treeItem(b, '加密筆記').click()
  await expect(editor(b)).toContainText('網頁的秘密')
  await expect.poll(() => b.locator('.cm-sd-image img').evaluate((i: HTMLImageElement) => i.naturalWidth), { timeout: 15_000 }).toBe(1)
  await ctxA.close()
  await ctxB.close()
})
