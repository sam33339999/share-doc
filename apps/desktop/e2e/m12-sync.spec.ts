import { readFileSync } from 'node:fs'
import { join as pathJoin } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { removeRelayData, startRelay, type RunningRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

// 兩個獨立的 App（各自的資料夾，等同兩台電腦）透過本機的 sd-relay 即時同步。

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

const status = (page: Page) => page.getByTestId('sync-status')

const GIF = readFileSync(pathJoin(__dirname, 'fixtures', 'moving.gif')).toString('base64')
// 1×1 的 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/** 在編輯器游標處貼上檔案（跟從剪貼簿貼上同一條路）。 */
async function paste(page: Page, b64: string, name: string, type: string) {
  await editor(page).evaluate(
    (el, f) => {
      const bytes = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))
      const dt = new DataTransfer()
      dt.items.add(new File([bytes], f.name, { type: f.type }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    },
    { b64, name, type },
  )
}

/** 打開同步設定，開始同步；回傳 Room ID。 */
async function startSync(page: Page, url: string): Promise<string> {
  await status(page).click()
  const dlg = page.getByTestId('sync-dialog')
  await dlg.getByTestId('sync-url').fill(url)
  const room = await dlg.getByTestId('sync-room-input').inputValue()
  await dlg.getByTestId('sync-start').click()
  await expect(dlg.getByTestId('sync-room')).toHaveText(room)
  await page.keyboard.press('Escape')
  await expect(status(page)).toHaveAttribute('data-state', 'online')
  return room
}

async function join(page: Page, url: string, room: string, name: string) {
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('join-workspace').click()
  const dlg = page.getByTestId('join-dialog')
  await dlg.getByTestId('join-name').fill(name)
  await dlg.getByTestId('join-url').fill(url)
  await dlg.getByTestId('join-room').fill(room)
  await dlg.getByTestId('join-submit').click()
  await expect(dlg).toBeHidden()
  await expect(page.getByTestId('workspace-name')).toHaveText(name)
  await expect(status(page)).toHaveAttribute('data-state', 'online')
}

test('兩個 App 透過 Relay 即時同步：檔案樹、正文、Database；斷線後補齊', async () => {
  test.setTimeout(120_000)
  // A 先寫一些內容，再開始同步
  await createNote(a.page, '共同筆記', 'A 寫的第一行')
  await settle(a.page)
  await expect(status(a.page)).toHaveAttribute('data-state', 'off')
  const room = await startSync(a.page, relay.url)

  // B 加入同一個 room：拿到 A 的檔案樹和內容
  await join(b.page, relay.url, room, '加入的工作區')
  await expect(treeItem(b.page, '共同筆記')).toBeVisible()
  await treeItem(b.page, '共同筆記').click()
  await expect(editor(b.page)).toContainText('A 寫的第一行')

  // 兩邊打開同一篇，即時看到對方打的字
  await treeItem(a.page, '共同筆記').click()
  await editor(b.page).click()
  await b.page.keyboard.press('ControlOrMeta+End')
  await b.page.keyboard.type('\nB 即時加的')
  await expect(editor(a.page)).toContainText('B 即時加的')
  await editor(a.page).click()
  await a.page.keyboard.press('ControlOrMeta+End')
  await a.page.keyboard.type('\nA 回覆')
  await expect(editor(b.page)).toContainText('A 回覆')

  // 圖片和 GIF：A 貼上，B 看得到（blob 走 Relay 的 HTTP）
  await paste(a.page, PNG, 'pixel.png', 'image/png')
  await expect(editor(a.page)).toContainText(/!\[pixel\.png\]\(blob:[0-9a-f]{64}\)/)
  await a.page.keyboard.press('Enter')
  await paste(a.page, GIF, 'demo.gif', 'image/gif')
  await expect(editor(a.page)).toContainText(/!\[demo\.gif\]\(blob:[0-9a-f]{64}\)/)
  await a.page.keyboard.press('Enter')
  await a.page.keyboard.type('圖片之後')
  await expect(editor(b.page)).toContainText('圖片之後')
  const img = b.page.locator('.cm-sd-image img[alt="pixel.png"]')
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth), { timeout: 15_000 }).toBe(1)
  await expect(b.page.getByTestId('gif-player').getByTestId('gif-frame-label')).toContainText('/ 120 格', { timeout: 15_000 })

  // 新增筆記、改名也會同步
  await createNote(b.page, 'B 的新筆記', '內容')
  await expect(treeItem(a.page, 'B 的新筆記')).toBeVisible()

  // Database：A 建立資料庫和一列，B 看得到
  await a.page.getByTestId('new-database').click()
  await expect(a.page.getByTestId('database-page')).toBeVisible()
  await a.page.getByTestId('note-title').fill('任務')
  await a.page.getByTestId('new-row').click()
  await a.page.getByTestId('row-page').getByTestId('row-title').fill('同步的任務')
  await a.page.keyboard.press('Escape')
  await treeItem(b.page, '任務').click()
  await expect(b.page.getByTestId('title-input').first()).toHaveValue('同步的任務')

  // Relay 停掉：兩邊顯示離線，各自繼續寫
  await relay.stop()
  await expect(status(a.page)).toHaveAttribute('data-state', /offline|connecting/)
  await expect(status(b.page)).toHaveAttribute('data-state', /offline|connecting/)
  await treeItem(a.page, '共同筆記').click()
  await editor(a.page).click()
  await a.page.keyboard.press('ControlOrMeta+End')
  await a.page.keyboard.type('\nA 離線時寫的')
  await treeItem(b.page, '共同筆記').click()
  await editor(b.page).click()
  await b.page.keyboard.press('ControlOrMeta+End')
  await b.page.keyboard.type('\nB 離線時寫的')
  await settle(a.page)
  await settle(b.page)

  // 用同一個資料夾、同一個埠重新啟動 Relay：兩邊自動重連（backoff 最多 10 秒），離線的修改合併
  relay = await startRelay({ data: relay.data, listen: new URL(relay.url).host })
  for (const p of [a.page, b.page]) {
    await expect(status(p)).toHaveAttribute('data-state', 'online', { timeout: 20_000 })
  }
  for (const p of [a.page, b.page]) {
    await expect(editor(p)).toContainText('A 離線時寫的')
    await expect(editor(p)).toContainText('B 離線時寫的')
  }

  // 停止同步：之後的修改不會送出
  await status(b.page).click()
  await b.page.getByTestId('sync-stop').click()
  await b.page.keyboard.press('Escape')
  await expect(status(b.page)).toHaveAttribute('data-state', 'off')
  await expect(b.page.getByTestId('sync-dialog')).toBeHidden()
  await editor(b.page).click()
  await b.page.keyboard.press('ControlOrMeta+End')
  await b.page.keyboard.type('\n只在 B')
  await expect(editor(b.page)).toContainText('只在 B')
  await settle(b.page)
  await expect(status(b.page)).toHaveAttribute('data-state', 'off')
  await a.page.waitForTimeout(500)
  await expect(editor(a.page)).not.toContainText('只在 B')
})

test('共編游標：同一篇裡看得到對方的頭像、游標和選取範圍（名稱來自設定頁）；離開這篇後消失', async () => {
  await a.page.getByTestId('open-settings').click()
  await a.page.getByTestId('settings-display-name').fill('小明')
  await a.page.keyboard.press('Escape')
  await createNote(a.page, '一起寫', '第一行\n第二行')
  const room = await startSync(a.page, relay.url)
  await join(b.page, relay.url, room, '加入的工作區')
  await treeItem(b.page, '一起寫').click()
  await expect(editor(b.page)).toContainText('第二行')

  // 標題列的頭像：B 沒有設定名稱，用預設的「訪客 1234」
  await expect(b.page.getByTestId('presence-user')).toHaveAttribute('title', '小明')
  await expect(a.page.getByTestId('presence-user')).toHaveCount(1)
  await expect(a.page.getByTestId('presence-user')).toHaveAttribute('title', /^訪客 \d{4}$/)

  // A 的游標和選取範圍出現在 B 的編輯器裡
  await editor(a.page).click()
  await a.page.keyboard.press('ControlOrMeta+End')
  await a.page.keyboard.press('Shift+Home')
  await expect(b.page.locator('.cm-ySelectionCaret')).toHaveCount(1)
  await expect(b.page.locator('.cm-ySelectionInfo')).toHaveText('小明')
  await expect(b.page.locator('.cm-ySelection')).toContainText('第二行')

  // B 改名稱：A 那邊跟著變
  await b.page.getByTestId('open-settings').click()
  await b.page.getByTestId('settings-display-name').fill('小華')
  await b.page.keyboard.press('Escape')
  await expect(a.page.getByTestId('presence-user')).toHaveAttribute('title', '小華')

  // B 去別篇：A 那邊的頭像消失
  await createNote(b.page, '別篇')
  await expect(a.page.getByTestId('presence-user')).toHaveCount(0)
})
