import { expect, test, type Locator, type Page } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'

// 同一個工作區開在好幾個分頁（同一個瀏覽器、同一份 IndexedDB）：分頁之間即時同步、合併快照不會弄丟別的分頁的修改；
// 只有一個分頁連 Relay，它關掉時別的分頁接手。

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
let seq = 0
const newAccount = (name: string) => ({ email: `t${Date.now()}-${seq++}@example.com`, password: 'password1', name })

async function signIn(scope: Locator, account: ReturnType<typeof newAccount>, mode: 'login' | 'register') {
  const form = scope.getByTestId('auth-form')
  await expect(form).toHaveAttribute('data-ready', 'true')
  if ((await form.getAttribute('data-mode')) !== mode) await form.getByTestId('auth-switch').click()
  await form.getByTestId('auth-email').fill(account.email)
  await form.getByTestId('auth-password').fill(account.password)
  if (mode === 'register') await form.getByTestId('auth-name').fill(account.name)
  await form.getByTestId('auth-submit').click()
  await expect(form).toBeHidden()
}

async function typeAtEnd(page: Page, text: string) {
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(text)
}

test('兩個分頁開同一個工作區：即時同步，重新整理後都在', async ({ context }) => {
  const a = await context.newPage()
  await a.goto('/')
  await expect(a.getByTestId('new-note')).toBeVisible()
  const b = await context.newPage()
  await b.goto('/')
  await expect(b.getByTestId('new-note')).toBeVisible()

  await a.getByTestId('new-note').click()
  await a.getByTestId('note-title').fill('分頁共筆')
  await a.getByTestId('note-title').press('Enter')
  await expect(editor(a)).toBeFocused()
  await a.waitForTimeout(100)
  await a.keyboard.type('A 寫的。')
  await treeItem(b, '分頁共筆').click()
  await expect(editor(b)).toContainText('A 寫的。')
  await typeAtEnd(b, 'B 寫的。')
  await expect(editor(a)).toContainText('A 寫的。B 寫的。')

  // 重新整理：兩個分頁寫的都存下來了（合併快照不弄丟別的分頁的修改見 host-wasm 的單元測試）
  await a.waitForTimeout(500)
  await a.reload()
  await b.reload()
  for (const p of [a, b]) {
    await treeItem(p, '分頁共筆').click()
    await expect(editor(p)).toContainText('A 寫的。B 寫的。')
  }
})

test('只有一個分頁連 Relay；別的分頁的修改也送得出去；它關掉時別的分頁接手', async ({ browser }) => {
  const ctx = await browser.newContext()
  const a = await ctx.newPage()
  await a.goto('/')
  await expect(a.getByTestId('new-note')).toBeVisible()
  const b = await ctx.newPage()
  await b.goto('/')
  await expect(b.getByTestId('new-note')).toBeVisible()
  const sockets: string[] = []
  for (const [name, p] of [['a', a], ['b', b]] as const) p.on('websocket', () => sockets.push(name))

  await a.getByTestId('new-note').click()
  await a.getByTestId('note-title').fill('分頁')
  await a.getByTestId('note-title').press('Enter')
  const me = newAccount('分頁使用者')
  await status(a).click()
  const dlg = a.getByTestId('sync-dialog')
  await dlg.getByTestId('sync-url').fill(relay.url)
  await signIn(dlg, me, 'register')
  await dlg.getByTestId('sync-start').click()
  await expect(dlg.getByTestId('sync-room')).toBeVisible()
  await a.keyboard.press('Escape')
  await expect(status(a)).toHaveAttribute('data-state', 'online')
  await expect(status(b)).toHaveAttribute('data-state', 'online') // 跟著領頭的分頁
  expect(sockets).toEqual(['a'])

  // 另一個瀏覽器（另一台裝置）
  const other = await browser.newContext()
  const c = await other.newPage()
  await c.goto('/')
  await c.getByTestId('workspace-switcher').click()
  await c.getByTestId('join-workspace').click()
  const join = c.getByTestId('join-dialog')
  await join.getByTestId('join-url').fill(relay.url)
  await signIn(join, me, 'login')
  await join.getByTestId('join-room-option').first().click()
  await join.getByTestId('join-name').fill('另一台')
  await join.getByTestId('join-submit').click()
  await expect(status(c)).toHaveAttribute('data-state', 'online')

  // B（沒有連 Relay 的分頁）寫的，經過 A 送到 C
  await treeItem(b, '分頁').click()
  await typeAtEnd(b, '從 B 分頁')
  await treeItem(c, '分頁').click()
  await expect(editor(c)).toContainText('從 B 分頁')
  // C 寫的，A 收到後也給 B
  await typeAtEnd(c, '，C 回覆')
  await expect(editor(b)).toContainText('從 B 分頁，C 回覆')

  // A 關掉：B 接手連 Relay
  await a.close()
  await expect.poll(() => sockets.includes('b'), { timeout: 15_000 }).toBe(true)
  await expect(status(b)).toHaveAttribute('data-state', 'online')
  await typeAtEnd(b, '，B 接手')
  await expect(editor(c)).toContainText('B 接手')
  await ctx.close()
  await other.close()
})
