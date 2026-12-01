import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const GIF = readFileSync(join(__dirname, 'fixtures', 'moving.gif')).toString('base64')

test('GIF 時間軸：播放、逐格、拖曳跳轉、縮圖預覽、重開後仍可使用', async () => {
  const { page } = s
  await createNote(page, '操作錄影', '步驟示範：\n')
  await editor(page).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'demo.gif', { type: 'image/gif' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, GIF)
  await expect(editor(page)).toContainText(/!\[demo\.gif\]\(blob:[0-9a-f]{64}\)/)
  await page.keyboard.press('Enter')
  await page.keyboard.type('之後的文字')

  const player = page.getByTestId('gif-player')
  await expect(player).toBeVisible()
  await expect(player.getByTestId('gif-frame-label')).toContainText('/ 120 格')
  await expect(player.getByTestId('gif-time')).toContainText('/ 6.00s')

  // 暫停後逐格
  await player.getByTestId('gif-play').click()
  const label = () => player.getByTestId('gif-frame-label').textContent()
  const before = Number((await label())!.match(/第 (\d+)/)![1])
  await player.getByTestId('gif-next').click()
  await expect(player.getByTestId('gif-frame-label')).toContainText(`第 ${(before % 120) + 1} /`)

  // 拖曳時間軸到中間 → 約第 60 格
  const track = player.getByTestId('gif-scrubber')
  const box = (await track.boundingBox())!
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2)
  await expect(player.getByTestId('gif-thumb-preview')).toBeVisible()
  await page.mouse.down()
  await page.mouse.up()
  const mid = Number((await label())!.match(/第 (\d+)/)![1])
  expect(mid).toBeGreaterThanOrEqual(58)
  expect(mid).toBeLessThanOrEqual(62)
  await expect(player.getByTestId('gif-canvas')).toHaveAttribute('data-frame', String(mid - 1))

  // 畫面真的是 GIF 的內容（紅色方塊在中間附近）
  const red = await player.getByTestId('gif-canvas').evaluate((c: HTMLCanvasElement) => {
    const d = c.getContext('2d')!.getImageData(0, 45, c.width, 1).data
    for (let x = 0; x < c.width; x++) if (d[x * 4]! > 200 && d[x * 4 + 1]! < 80) return x
    return -1
  })
  expect(red).toBeGreaterThan(60)
  expect(red).toBeLessThan(100)

  await settle(page)
  await s.app.close()
  s = await launch(s.userData)
  await expect(s.page.getByTestId('gif-player').getByTestId('gif-frame-label')).toContainText('/ 120 格')
})

test('GIF 調整大小：拖曳右下角，寫回 ![說明|寬](…)，播放器跟著變大小，預覽模式也一樣', async () => {
  const { page } = s
  await createNote(page, '縮放', '前面\n')
  await editor(page).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'demo.gif', { type: 'image/gif' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, GIF)
  // 貼上是非同步的（先存檔再插入）：等語法出現才換行，不然游標會停在圖片那一行（顯示原始碼，不是播放器）
  await expect(editor(page)).toContainText(/!\[demo\.gif\]\(blob:[0-9a-f]{64}\)/)
  await page.keyboard.press('Enter')
  await page.keyboard.type('後面')
  const canvas = page.getByTestId('gif-canvas')
  await expect(canvas).toBeVisible({ timeout: 15_000 })
  const width = () => canvas.evaluate((c) => Math.round(c.getBoundingClientRect().width))
  const natural = await canvas.evaluate((c: HTMLCanvasElement) => c.width)
  expect(await width()).toBe(natural)

  // 拖曳把手縮小 40px
  const handle = page.locator('.cm-sd-media.sd-image-resizable').getByTestId('image-resize')
  const h = (await handle.boundingBox())!
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + h.width / 2 - 40, h.y + h.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect.poll(width).toBe(natural - 40)
  await page.getByTestId('note-title').click()
  await expect(page.getByTestId('gif-player')).toBeVisible()
  // 原始碼模式看得到寫回去的語法
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toContainText(new RegExp(`!\\[demo\\.gif\\|${natural - 40}\\]\\(blob:[0-9a-f]{64}\\)`))

  // 預覽模式照著同樣的寬度顯示
  await page.getByTestId('mode-preview').click()
  await expect.poll(() => page.getByTestId('markdown-preview').getByTestId('gif-canvas').evaluate((c) => Math.round(c.getBoundingClientRect().width))).toBe(natural - 40)
})
