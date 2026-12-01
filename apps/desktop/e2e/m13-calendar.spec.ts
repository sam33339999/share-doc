import { expect, test, type Locator, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { settle, treeItem } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const pad = (n: number) => String(n).padStart(2, '0')
const now = new Date()
const month = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`
const day = (d: number) => `${month}-${pad(d)}`
const cell = (page: Page, d: string) => page.locator(`[data-testid="calendar-day"][data-day="${d}"]`)

/**
 * 用滑鼠拖曳（dnd-kit 要先移動超過 5px 才會開始）。
 * CI 上偶爾拖曳一開始就被取消（dnd-kit 遇到 pointercancel、resize 之類的事件會取消，trace 看不出是哪一個），
 * 所以先確認真的開始拖曳了（卡片有 data-dragging）才往目標移動；沒開始就放開重來，最多三次。
 */
async function drag(page: Page, from: Locator, to: Locator) {
  // Radix 的對話框關閉後，body 的 pointer-events: none 要等動畫結束才拿掉；在那之前按下滑鼠不會開始拖曳
  await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none')
  const dragging = page.locator('[data-testid="calendar-event"][data-dragging]')
  for (let attempt = 0; ; attempt++) {
    await to.scrollIntoViewIfNeeded()
    await from.scrollIntoViewIfNeeded()
    const a = (await from.boundingBox())!
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
    await page.mouse.down()
    await page.mouse.move(a.x + a.width / 2 + 10, a.y + a.height / 2 + 10, { steps: 5 })
    const started = await dragging
      .first()
      .waitFor({ timeout: 1000 })
      .then(() => true)
      .catch(() => false)
    if (started) break
    await page.mouse.up()
    if (attempt >= 2) throw new Error('拖曳一直沒有開始')
    // 沒開始拖曳就放開 = 點了卡片，會打開 Row Page：關掉再重來
    const rowPage = page.getByTestId('row-page')
    if (await rowPage.isVisible()) {
      await page.keyboard.press('Escape')
      await expect(rowPage).toBeHidden()
    }
    await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none')
    await page.waitForTimeout(200)
  }
  // 像真人一樣拖：目標不在畫面中間時，游標停在那個方向的邊緣，讓 dnd-kit 自動捲動，捲到了再對準放開。
  // （直接把游標移到畫面外的座標會放在錯的地方：目標在第幾週跟月份有關，CI 的字型又比較高，曾經因此只在某些月份失敗）
  const scroller = page.getByTestId('calendar-view')
  for (let i = 0; ; i++) {
    if (i >= 80) throw new Error('拖曳時一直捲不到目標')
    const c = (await scroller.boundingBox())!
    const b = (await to.boundingBox())!
    const x = b.x + b.width / 2
    // 目標露出來的那一段（日曆看的是游標在哪一格上，不用整格都看得到）
    const top = Math.max(b.y, c.y)
    const bottom = Math.min(b.y + b.height, c.y + c.height)
    if (bottom - top < 10) {
      // 完全看不到：游標放在那個方向邊緣區的中段（dnd-kit 的邊緣區是 20%，越靠邊捲越快，太快會捲過頭）
      const edge = c.height * 0.1
      await page.mouse.move(x, b.y < c.y ? c.y + edge : c.y + c.height - edge, { steps: 3 })
      await page.waitForTimeout(50)
      continue
    }
    // 對準露出來的那段。在邊緣區時 dnd-kit 還會再捲一點，等位置不再變動才放開
    await page.mouse.move(x, (top + bottom) / 2, { steps: 3 })
    await page.waitForTimeout(100)
    const again = (await to.boundingBox())!
    if (Math.abs(again.y - b.y) < 1) break
  }
  await page.mouse.up()
  // dnd-kit 放開後 50ms 內會攔下下一個 click（避免誤觸卡片），真人不會這麼快
  await page.waitForTimeout(100)
}

test('日曆檢視：依日期欄位排列，點格子新增、拖曳改日期、沒有日期的拖進來', async () => {
  const { page } = s
  // 很矮的視窗：不管這個月的 20 號在第幾週，月曆都要捲動，拖曳一定會用到自動捲動
  // （以前 600 高時，只有 20 號排在比較下面的月份才需要捲動，CI 在那些月份才失敗）
  await s.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1008, 460))
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('行事曆')
  await expect(treeItem(page, '行事曆')).toBeVisible()

  // 還沒有日期欄位：日曆提示要先新增
  await page.getByTestId('add-view').click()
  await page.getByTestId('add-calendar').click()
  await expect(page.getByTestId('calendar-setup')).toContainText('日期')

  // 一鍵新增日期欄位並套用
  await page.getByTestId('calendar-add-date-prop').click()
  await expect(page.getByTestId('calendar-view')).toBeVisible()
  await expect(page.getByTestId('calendar-title')).toHaveAttribute('data-month', month)

  // 在 10 號新增一列
  await cell(page, day(10)).hover()
  await cell(page, day(10)).getByTestId('calendar-add').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill('開會')
  await page.keyboard.press('Escape')
  await expect(row).toBeHidden()
  await expect(cell(page, day(10)).getByTestId('calendar-event')).toHaveText('開會')

  // 拖到 15 號
  await drag(page, cell(page, day(10)).getByTestId('calendar-event'), cell(page, day(15)))
  await expect(cell(page, day(15)).getByTestId('calendar-event')).toHaveText('開會')
  await expect(cell(page, day(10)).getByTestId('calendar-event')).toHaveCount(0)

  // 沒有日期的列出現在下面，拖進 20 號就設定日期
  await page.getByTestId('new-row').click()
  await row.getByTestId('row-title').fill('還沒排')
  await page.keyboard.press('Escape')
  await expect(row).toBeHidden()
  const undated = page.getByTestId('calendar-undated')
  await expect(undated).toContainText('還沒排')
  await drag(page, undated.getByTestId('calendar-event'), cell(page, day(20)))
  await expect(cell(page, day(20)).getByTestId('calendar-event')).toHaveText('還沒排')
  await expect(undated).toHaveCount(0)

  // 換月份；「今天」回到這個月
  await page.getByTestId('calendar-next').click()
  await expect(page.getByTestId('calendar-title')).not.toHaveAttribute('data-month', month)
  await expect(page.getByTestId('calendar-event')).toHaveCount(0)
  await page.getByTestId('calendar-today').click()
  await expect(page.getByTestId('calendar-title')).toHaveAttribute('data-month', month)

  // 表格檢視看得到日期；新增第二個日期欄位，日曆可以改用它
  await page.getByTestId('date-prop-button').click()
  await expect(page.getByTestId('date-prop-select')).toHaveValue(/.+/)
  await page.keyboard.press('Escape')
  await page.getByTestId('view-tab').first().click()
  const dateOf = (title: string) =>
    page.getByTestId('table-row').filter({ has: page.locator(`[data-testid="title-input"][value="${title}"]`) }).locator('input[type="date"]')
  await expect(dateOf('開會')).toHaveValue(day(15))
  await expect(dateOf('還沒排')).toHaveValue(day(20))

  // 重新開啟後日曆檢視和月份都還在
  await settle(page)
  await s.app.close()
  s = await launch(s.userData)
  await treeItem(s.page, '行事曆').click()
  await s.page.getByTestId('view-tab').filter({ hasText: '日曆' }).click()
  await expect(cell(s.page, day(15)).getByTestId('calendar-event')).toHaveText('開會')
})
