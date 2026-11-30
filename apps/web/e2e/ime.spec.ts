import { expect, test, type Page } from '@playwright/test'

/**
 * Web 版的輸入法組字。只有 Chromium 有 CDP 可以模擬組字；完整的項目在桌面版 m9-ime.spec.ts。
 */
test.skip(({ browserName }) => browserName !== 'chromium', '只有 Chromium 能用 CDP 模擬輸入法')

const editor = (page: Page) => page.locator('[data-testid="markdown-editor"] .cm-content')

async function ime(page: Page) {
  const cdp = await page.context().newCDPSession(page)
  return async (steps: string[], result: string) => {
    for (const text of steps) await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    await cdp.send('Input.insertText', { text: result })
  }
}

test('標題和正文：組字中按 Enter 只確認選字', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('new-note').click()
  const title = page.getByTestId('note-title')
  await title.click()
  const type = await ime(page)
  await type(['ㄅ', 'ㄅㄧˇ'], '筆')
  await expect(title).toBeFocused()
  await expect(title).toHaveValue('筆')
  await page.keyboard.press('Enter')
  await expect(editor(page)).toBeFocused()

  await type(['ㄐ', 'ㄐㄧㄣ'], '今')
  await type(['ㄊ', 'ㄊㄧㄢ'], '天')
  await expect(editor(page)).toHaveText('今天')
  await expect(editor(page).locator('.cm-line')).toHaveCount(1)
})
