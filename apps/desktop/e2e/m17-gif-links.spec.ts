import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

// GIF 自動切段落、時間點連結 [[筆記#t=…]]、複製時間點的連結。
// scenes.gif：三個場景各 10 格、每格 100ms（crates/core 的 media 測試確認它切成 [0, 10, 20]）。

const SCENES = readFileSync(join(__dirname, 'fixtures', 'scenes.gif')).toString('base64')

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function pasteGif(page: Page) {
  await editor(page).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'scenes.gif', { type: 'image/gif' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, SCENES)
}

const player = (page: Page) => page.getByTestId('gif-player')
const frameLabel = (page: Page) => player(page).getByTestId('gif-frame-label')

/** 點一個渲染後的 [[連結]]（先讓游標離開正文）。 */
async function clickLink(page: Page, text: string) {
  await page.getByTestId('note-title').click()
  await page.locator('.cm-sd-wikilink', { hasText: text }).click()
}

test('自動切段落：時間軸上的標記、上一段 / 下一段；複製這個時間點的連結', async () => {
  const { page } = s
  await createNote(page, '示範')
  await editor(page).click()
  await pasteGif(page)
  await page.keyboard.press('Enter')
  await page.keyboard.type('GIF 下面')
  await page.getByTestId('note-title').click()

  await expect(player(page).getByTestId('gif-seg-label')).toHaveText('第 1 / 3 段')
  await expect(player(page).getByTestId('gif-seg-mark')).toHaveCount(2)
  await player(page).getByTestId('gif-play').click() // 暫停
  await player(page).getByTestId('gif-next-seg').click()
  await expect(frameLabel(page)).toHaveText('第 11 / 30 格')
  await player(page).getByTestId('gif-next-seg').click()
  await expect(frameLabel(page)).toHaveText('第 21 / 30 格')
  await expect(player(page).getByTestId('gif-seg-label')).toHaveText('第 3 / 3 段')

  await player(page).getByTestId('gif-copy-link').click()
  await expect(page.getByText('已複製連結：[[示範#scenes.gif&t=2]]')).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('[[示範#scenes.gif&t=2]]')
})

test('時間點連結：從別篇點 #t=、#frame=、#seg=，跳到那篇的 GIF 並暫停；同一篇的 [[#frame=…]]', async () => {
  const { page } = s
  await createNote(page, '示範')
  await editor(page).click()
  await pasteGif(page)
  await page.keyboard.press('Enter')
  await page.keyboard.type('看第五格 [[#frame=5]]')
  await settle(page)
  await createNote(page, '索引', '[[示範#t=1.05]] [[示範#frame=25|第 25 格]] [[示範#scenes.gif&seg=3|第三段]]')
  await settle(page)

  await clickLink(page, '示範#t=1.05')
  await expect(page.getByTestId('note-title')).toHaveValue('示範')
  await expect(frameLabel(page)).toHaveText('第 11 / 30 格')
  await expect(player(page).getByTestId('gif-play')).toHaveAttribute('aria-label', '播放') // 暫停中

  await treeItem(page, '索引').click()
  await clickLink(page, '第 25 格')
  await expect(frameLabel(page)).toHaveText('第 25 / 30 格')

  await treeItem(page, '索引').click()
  await clickLink(page, '第三段')
  await expect(frameLabel(page)).toHaveText('第 21 / 30 格')

  // 同一篇
  await clickLink(page, '#frame=5')
  await expect(frameLabel(page)).toHaveText('第 5 / 30 格')
})
