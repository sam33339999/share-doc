import { expect, type Page } from '@playwright/test'

export const editor = (page: Page) => page.locator('[data-testid="markdown-editor"] .cm-content')
export const treeItem = (page: Page, title: string) =>
  page.locator('[data-testid="tree-item"]').filter({ has: page.locator('.sd-tree-title', { hasText: new RegExp(`^${title}$`) }) })

/** 用側欄按鈕建立一篇筆記，輸入標題和內容。 */
export async function createNote(page: Page, title: string, body = '') {
  await page.getByTestId('new-note').click()
  const titleInput = page.getByTestId('note-title')
  await expect(titleInput).toBeFocused({ timeout: 5000 }).catch(() => titleInput.click())
  await titleInput.click()
  await titleInput.fill(title)
  await titleInput.press('Enter')
  if (body) {
    await editor(page).click()
    await page.keyboard.type(body)
  }
  await expect(treeItem(page, title)).toBeVisible()
}

/** 等 IPC 把 update 寫進 SQLite。 */
export const settle = (page: Page) => page.waitForTimeout(300)
