import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

test('文字格式：選取後用工具列和快捷鍵改粗體、顏色、螢光筆，混合和預覽模式都顯示出來，可以清除格式', async () => {
  const { page } = s
  await createNote(page, '格式', '紅色重點 一般文字')
  const ed = editor(page)

  // 選「紅色重點」：Ctrl+B 粗體，工具列改成紅色，再加螢光筆
  await page.keyboard.press('Home')
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight')
  await page.keyboard.press('ControlOrMeta+b')
  await expect(ed).toHaveText('**紅色重點** 一般文字')
  const toolbar = page.getByTestId('layout-toolbar')
  await expect(toolbar.getByTestId('format-italic')).toBeVisible()
  await toolbar.getByTestId('format-color').click()
  await expect(toolbar.getByTestId('format-palette')).toBeVisible()
  await toolbar.getByTestId('format-color-red').click()
  await toolbar.getByTestId('format-highlight').click()
  const source = '**<span style="color: #d44c47"><mark>紅色重點</mark></span>** 一般文字'
  await expect(ed).toHaveText(source)

  // 游標離開：混合模式藏起標籤，顯示顏色和螢光筆
  await page.getByTestId('note-title').click()
  await expect(ed).toHaveText('紅色重點 一般文字')
  const red = ed.locator('.cm-sd-color[data-color="red"]')
  await expect(red).toHaveText('紅色重點')
  expect(await red.evaluate((el) => getComputedStyle(el).color)).toBe('rgb(212, 76, 71)')
  await expect(ed.locator('.cm-sd-mark')).toHaveText('紅色重點')

  // 預覽模式
  await page.getByTestId('mode-preview').click()
  const preview = page.locator('.sd-preview')
  await expect(preview.locator('strong > span.sd-color[data-color="red"] > mark')).toHaveText('紅色重點')

  // 深色主題：選單上的顏色換成比較亮的
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-personal').click()
  await page.getByTestId('settings-tab-appearance').click()
  await page.getByTestId('settings-theme-dark').click()
  await page.keyboard.press('Escape')
  expect(await preview.locator('span.sd-color').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(223, 84, 82)')
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-theme-light').click()
  await page.keyboard.press('Escape')

  // 回到混合模式：整行選起來清除格式
  await page.getByTestId('mode-hybrid').click()
  await ed.click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.getByTestId('format-clear').click()
  await expect(ed).toHaveText('紅色重點 一般文字')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(ed).toHaveText(source)
})

// 唯讀的編輯器沒有工具列：在 packages/editor/test/inline-format.test.ts 測
test('工具列只在有選取時出現', async () => {
  const { page } = s
  await createNote(page, '工具列', '一段文字')
  await expect(page.getByTestId('layout-toolbar')).toHaveCount(0)
  await page.keyboard.press('Shift+Home')
  await expect(page.getByTestId('layout-toolbar').getByTestId('format-bold')).toBeVisible()
  await page.keyboard.press('End')
  await expect(page.getByTestId('layout-toolbar')).toHaveCount(0)
})
