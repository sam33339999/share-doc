import { expect, test, type Page } from '@playwright/test'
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
  await a.keyboard.type('A 的內容')
  await status(a).click()
  await a.getByTestId('sync-url').fill(relay.url)
  const room = await a.getByTestId('sync-room-input').inputValue()
  await a.getByTestId('sync-start').click()
  await a.keyboard.press('Escape')
  await expect(status(a)).toHaveAttribute('data-state', 'online')

  // B 加入
  await b.getByTestId('workspace-switcher').click()
  await b.getByTestId('join-workspace').click()
  await b.getByTestId('join-name').fill('加入')
  await b.getByTestId('join-url').fill(relay.url)
  await b.getByTestId('join-room').fill(room)
  await b.getByTestId('join-submit').click()
  await expect(status(b)).toHaveAttribute('data-state', 'online')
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
  await a.getByTestId('settings-display-name').fill('Alice')
  await a.keyboard.press('Escape')
  await a.getByTestId('new-note').click()
  await a.getByTestId('note-title').fill('一起寫')
  await a.getByTestId('note-title').press('Enter')
  await a.keyboard.type('第一行\n第二行')
  await status(a).click()
  await a.getByTestId('sync-url').fill(relay.url)
  const room = await a.getByTestId('sync-room-input').inputValue()
  await a.getByTestId('sync-start').click()
  await a.keyboard.press('Escape')
  await expect(status(a)).toHaveAttribute('data-state', 'online')

  await b.getByTestId('workspace-switcher').click()
  await b.getByTestId('join-workspace').click()
  await b.getByTestId('join-name').fill('加入')
  await b.getByTestId('join-url').fill(relay.url)
  await b.getByTestId('join-room').fill(room)
  await b.getByTestId('join-submit').click()
  await expect(status(b)).toHaveAttribute('data-state', 'online')
  await treeItem(b, '一起寫').click()
  await expect(editor(b)).toContainText('第二行')

  await expect(b.getByTestId('presence-user')).toHaveAttribute('title', 'Alice')
  await expect(a.getByTestId('presence-user')).toHaveAttribute('title', /^訪客 \d{4}$/)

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
