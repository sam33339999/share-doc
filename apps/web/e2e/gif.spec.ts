import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'

const GIF = readFileSync(join(import.meta.dirname, '../../../packages/host-api/test/fixtures/moving.gif')).toString('base64')

test('GIF 時間軸在瀏覽器裡也能用（wasm 解碼）', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('new-note').click()
  await page.getByTestId('note-title').fill('gif')
  await page.getByTestId('note-title').press('Enter')
  const ed = page.locator('[data-testid="markdown-editor"] .cm-content')
  await ed.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'demo.gif', { type: 'image/gif' }))
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  }, GIF)
  await expect(ed).toContainText(/blob:[0-9a-f]{64}/)
  await page.keyboard.press('Enter')
  const player = page.getByTestId('gif-player')
  await expect(player.getByTestId('gif-frame-label')).toContainText('/ 120 格')
  await player.getByTestId('gif-play').click()
  await player.getByTestId('gif-next').click()
  await expect(player.getByTestId('gif-canvas')).toHaveAttribute('data-frame', /\d+/)
})
