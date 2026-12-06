import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, treeItem } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

test('上一頁／下一頁：點雙向連結過去後可以回來（按鈕、Alt+←／→、指令面板）', async () => {
  const { page } = s
  const title = page.getByTestId('note-title')
  const back = page.getByTestId('nav-back')
  const forward = page.getByTestId('nav-forward')

  await createNote(page, '目標', '這裡是目標')
  await createNote(page, '來源', '請看 [[目標]] 的說明\n')
  await page.getByTestId('mode-preview').click()
  await expect(forward).toBeDisabled()

  // 點雙向連結過去
  await page.getByTestId('markdown-preview').locator('.sd-wikilink', { hasText: '目標' }).click()
  await expect(title).toHaveValue('目標')
  await expect(back).toBeEnabled()

  // 按鈕
  await back.click()
  await expect(title).toHaveValue('來源')
  await expect(forward).toBeEnabled()
  await forward.click()
  await expect(title).toHaveValue('目標')
  await expect(forward).toBeDisabled()

  // 快捷鍵（macOS 的編輯器裡 ⌥←／→ 是移動一個字，所以先讓焦點離開編輯器）
  await treeItem(page, '目標').focus()
  await page.keyboard.press('Alt+ArrowLeft')
  await expect(title).toHaveValue('來源')
  await page.keyboard.press('Alt+ArrowRight')
  await expect(title).toHaveValue('目標')

  // 指令面板
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('上一頁')
  await page.locator('[data-command="back"]').click()
  await expect(title).toHaveValue('來源')

  // 回來後開了別的頁面：沒有「下一頁」了，指令面板也不列
  await treeItem(page, '目標').click()
  await expect(title).toHaveValue('目標')
  await expect(forward).toBeDisabled()
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('forward')
  await expect(page.locator('[data-command="forward"]')).toHaveCount(0)
  await page.keyboard.press('Escape')

  // 側欄收起來也有
  await page.getByTestId('sidebar-toggle').click()
  await back.click()
  await expect(title).toHaveValue('來源')
})
