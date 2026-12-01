import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

test('匯出 zip 下載，再匯入成新的工作區', async ({ page }) => {
  await page.goto('/')
  await page.getByTestId('new-note').click()
  await page.getByTestId('note-title').fill('網頁筆記')
  await page.getByTestId('note-title').press('Enter')
  // 等編輯器真的拿到焦點再打字（WebKit 移動游標可能晚於自動化工具送出的第一個字，見 sync.spec.ts 的 focusedEditor）
  await expect(page.locator('[data-testid="markdown-editor"] .cm-content')).toBeFocused()
  await page.waitForTimeout(100)
  await page.keyboard.type('要被匯出的內容')
  await page.waitForTimeout(300)

  await page.getByTestId('workspace-switcher').click()
  const downloadPromise = page.waitForEvent('download')
  await page.getByTestId('export-workspace').click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toMatch(/^我的工作區-\d{4}-\d{2}-\d{2}\.zip$/)
  const zipPath = await download.path()
  expect(readFileSync(zipPath).subarray(0, 2).toString()).toBe('PK')
  await expect(page.getByText(/已匯出 \d+ 個檔案/)).toBeVisible()
  await expect(page.getByTestId('export-workspace')).toBeHidden() // 選單關閉動畫結束

  await page.getByTestId('workspace-switcher').click()
  const chooserPromise = page.waitForEvent('filechooser')
  await page.getByTestId('import-workspace').click()
  const chooser = await chooserPromise
  await chooser.setFiles({ name: '備份.zip', mimeType: 'application/zip', buffer: readFileSync(zipPath) })
  await expect(page.getByTestId('workspace-name')).toHaveText('備份')
  await page.locator('[data-testid="tree-item"]', { hasText: '網頁筆記' }).click()
  await expect(page.locator('[data-testid="markdown-editor"] .cm-content')).toContainText('要被匯出的內容')

  await page.getByTestId('open-search').click()
  await page.getByTestId('search-input').fill('匯出')
  await expect(page.getByTestId('search-hit')).toHaveCount(1)
})
