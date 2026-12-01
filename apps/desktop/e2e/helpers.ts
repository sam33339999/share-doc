import { expect, type Locator, type Page } from '@playwright/test'

export const editor = (page: Page) => page.locator('[data-testid="markdown-editor"] .cm-content')
export const treeItem = (page: Page, title: string) =>
  page.locator('[data-testid="tree-item"]').filter({ has: page.locator('.sd-tree-title', { hasText: new RegExp(`^${title}$`) }) })

/** 用側欄按鈕建立一篇筆記，輸入標題和內容。 */
export async function createNote(page: Page, title: string, body = '') {
  await page.getByTestId('new-note').click()
  const titleInput = page.getByTestId('note-title')
  await expect(titleInput).toBeFocused({ timeout: 5000 }).catch(() => titleInput.click())
  await titleInput.click()
  await titleInput.fill(title)
  await titleInput.press('Enter')
  if (body) {
    await editor(page).click()
    await page.keyboard.type(body)
  }
  await expect(treeItem(page, title)).toBeVisible()
}

/** 等 IPC 把 update 寫進 SQLite。 */
export const settle = (page: Page) => page.waitForTimeout(300)

// ── Relay 帳號（同步一定要登入） ──

export interface Account {
  email: string
  password: string
  name: string
}

let accountSeq = 0
/** 每次都是新的 email。 */
export const newAccount = (name = '使用者'): Account => ({ email: `u${Date.now()}-${accountSeq++}@example.com`, password: 'password1', name })

export const syncStatus = (page: Page) => page.getByTestId('sync-status')

/** 在畫面上的登入表單（auth-form）登入或註冊；scope 是表單所在的對話框。 */
export async function signIn(scope: Locator, account: Account, mode: 'login' | 'register') {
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

/** 打開同步設定，登入（或註冊）後開始同步；回傳 Room ID。 */
export async function startSync(page: Page, url: string, account: Account, mode: 'login' | 'register' = 'register'): Promise<string> {
  await syncStatus(page).click()
  const dlg = page.getByTestId('sync-dialog')
  await dlg.getByTestId('sync-url').fill(url)
  await signIn(dlg, account, mode)
  const room = await dlg.getByTestId('sync-room-input').inputValue()
  await dlg.getByTestId('sync-start').click()
  await expect(dlg.getByTestId('sync-room')).toHaveText(room)
  await page.keyboard.press('Escape')
  await expect(syncStatus(page)).toHaveAttribute('data-state', 'online')
  return room
}

/** 「加入 Relay 上的工作區」：用 Relay 位址登入，從我能進的工作區裡選第一個。 */
export async function joinRoom(page: Page, url: string, account: Account, name: string, mode: 'login' | 'register' = 'login') {
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('join-workspace').click()
  const dlg = page.getByTestId('join-dialog')
  await dlg.getByTestId('join-url').fill(url)
  await signIn(dlg, account, mode)
  await dlg.getByTestId('join-room-option').first().click()
  await dlg.getByTestId('join-name').fill(name)
  await dlg.getByTestId('join-submit').click()
  await expect(dlg).toBeHidden()
  await expect(page.getByTestId('workspace-name')).toHaveText(name)
  await expect(syncStatus(page)).toHaveAttribute('data-state', 'online')
}

/** 用邀請連結加入（沒帳號就註冊）。 */
export async function joinWithInvite(page: Page, link: string, account: Account, mode: 'login' | 'register' = 'register') {
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('join-workspace').click()
  const dlg = page.getByTestId('join-dialog')
  await dlg.getByTestId('join-url').fill(link)
  await expect(dlg.getByTestId('join-invite-info')).toBeVisible()
  await signIn(dlg, account, mode)
  await dlg.getByTestId('join-submit').click()
  await expect(dlg).toBeHidden()
  await expect(syncStatus(page)).toHaveAttribute('data-state', 'online')
}
