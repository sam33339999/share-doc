import { expect, test, type Locator, type Page } from '@playwright/test'
import { removeRelayData, startRelay } from '../../../packages/sync-client/testing/relay'
import { cleanup, launch } from './fixtures'
import { createNote, editor, startSync, syncStatus, treeItem } from './helpers'

const sidebar = (page: Page) => page.locator('[data-region="sidebar"]')
const width = async (l: Locator) => (await l.boundingBox())!.width

/** 對話框裡的東西都在對話框裡面（不會超出右邊）。 */
async function expectNoOverflow(dlg: Locator) {
  const r = await dlg.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const worst = Math.max(...[...el.querySelectorAll('*')].map((c) => c.getBoundingClientRect().right))
    return { scroll: el.scrollWidth - el.clientWidth, over: worst - box.right }
  })
  expect(r.scroll).toBeLessThanOrEqual(1)
  expect(r.over).toBeLessThanOrEqual(1)
}

test('側欄可以收起、展開、拖曳調整寬度，重開 App 後還記得', async () => {
  const first = await launch()
  const { page } = first
  try {
    await createNote(page, '側欄測試')
    const bar = sidebar(page)
    await expect(bar).toHaveAttribute('data-collapsed', 'false')
    const before = await width(bar)

    // 標題比側欄寬：這一列不會超出側欄，尾巴變成「…」，游標停上去看得到完整的標題
    const long = '一個非常非常長的標題 Runtime Qwen4-35B-A3B-Jetson-AGX-Orin-64GB 部署筆記'
    await createNote(page, long)
    const title = treeItem(page, long).locator('.sd-tree-title')
    await expect(title).toHaveAttribute('title', long)
    const barBox = (await bar.boundingBox())!
    const rowBox = (await treeItem(page, long).boundingBox())!
    expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(barBox.x + barBox.width)
    expect(await title.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)

    // 拖曳右邊的把手：變寬
    const handle = page.getByTestId('sidebar-resize')
    const h = (await handle.boundingBox())!
    await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
    await page.mouse.down()
    await page.mouse.move(h.x + h.width / 2 + 80, h.y + h.height / 2, { steps: 5 })
    await page.mouse.up()
    await expect.poll(() => width(bar)).toBeGreaterThan(before + 60)
    const wide = await width(bar)

    // 收起：只剩一排圖示，檔案樹不見，但還能新增、開設定、看同步狀態
    await page.getByTestId('sidebar-toggle').click()
    await expect(bar).toHaveAttribute('data-collapsed', 'true')
    await expect(treeItem(page, '側欄測試')).toBeHidden()
    expect(await width(bar)).toBeLessThan(60)
    await expect(bar.getByTestId('open-settings')).toBeVisible()
    await expect(syncStatus(page)).toBeVisible()
    await bar.getByTestId('open-settings').click()
    await expect(page.getByTestId('settings-dialog')).toBeVisible()
    await page.keyboard.press('Escape')

    // 快捷鍵展開，寬度是剛剛拖的
    await page.locator('[data-region="main"]').click()
    await page.keyboard.press('ControlOrMeta+\\')
    await expect(bar).toHaveAttribute('data-collapsed', 'false')
    await expect(treeItem(page, '側欄測試')).toBeVisible()
    expect(Math.abs((await width(bar)) - wide)).toBeLessThanOrEqual(2)

    // Ctrl+B：不在編輯器裡時也是收起／展開
    await page.getByTestId('note-title').focus()
    await page.keyboard.press('ControlOrMeta+b')
    await expect(bar).toHaveAttribute('data-collapsed', 'true')
    await page.keyboard.press('ControlOrMeta+b')
    await expect(bar).toHaveAttribute('data-collapsed', 'false')
    // 編輯器裡 Ctrl+B 還是粗體，側欄不動
    await editor(page).click()
    await page.keyboard.press('ControlOrMeta+b')
    await page.keyboard.insertText('粗體')
    await expect(editor(page)).toContainText('**粗體**')
    await expect(bar).toHaveAttribute('data-collapsed', 'false')

    // 收起來再關掉 App
    await page.keyboard.press('ControlOrMeta+\\')
    await expect(bar).toHaveAttribute('data-collapsed', 'true')
  } finally {
    await first.app.close()
  }

  const second = await launch(first.userData)
  try {
    const bar = sidebar(second.page)
    await expect(bar).toHaveAttribute('data-collapsed', 'true')
    await second.page.getByTestId('sidebar-toggle').click()
    await expect(bar).toHaveAttribute('data-collapsed', 'false')
    // 按兩下把手恢復預設寬度
    const wide = await width(bar)
    await second.page.getByTestId('sidebar-resize').dblclick()
    await expect.poll(() => width(bar)).toBeLessThan(wide - 60)
  } finally {
    await second.app.close()
    cleanup(first.userData)
  }
})

test('同步設定：很長的帳號也不會超出對話框；用過的 Relay 可以在同步設定和加入工作區時選', async () => {
  test.setTimeout(90_000)
  const relay = await startRelay()
  const { app, page, userData } = await launch()
  try {
    const me = { email: `a-really-long-email-address-for-overflow-${Date.now()}@example-company.com`, password: 'password1', name: '很長' }
    await startSync(page, relay.url, me)

    // 已同步的對話框：內容都在框裡
    await syncStatus(page).click()
    const dlg = page.getByTestId('sync-dialog')
    await expect(dlg.getByTestId('sync-account')).toBeVisible()
    await expectNoOverflow(dlg)

    // 停止同步後，用過的 Relay 出現在清單裡，點了就填進位址
    await dlg.getByTestId('sync-stop').click()
    await expect(dlg.getByTestId('sync-url')).toBeVisible()
    const history = dlg.getByTestId('relay-history-item')
    await expect(history).toHaveCount(1)
    await expect(history.first()).toHaveText(relay.url)
    await dlg.getByTestId('sync-url').fill('ws://example.invalid/sync')
    await history.first().click()
    await expect(dlg.getByTestId('sync-url')).toHaveValue(relay.url)
    await expectNoOverflow(dlg)
    await page.keyboard.press('Escape')

    // 「加入 Relay 上的工作區」也可以選；選了就能登入、列出工作區
    await page.getByTestId('workspace-switcher').click()
    await page.getByTestId('join-workspace').click()
    const join = page.getByTestId('join-dialog')
    await join.getByTestId('join-url').fill('')
    await join.getByTestId('relay-history-item').first().click()
    await expect(join.getByTestId('join-url')).toHaveValue(relay.url)
    await expect(join.getByTestId('join-room-option')).toHaveCount(1)
    await expectNoOverflow(join)

    // 從清單移除
    await join.getByTestId('relay-history-forget').first().click()
    await expect(join.getByTestId('relay-history')).toBeHidden()
  } finally {
    await app.close()
    cleanup(userData)
    await relay.stop()
    removeRelayData(relay.data)
  }
})
