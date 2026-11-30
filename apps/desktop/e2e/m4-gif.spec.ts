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
