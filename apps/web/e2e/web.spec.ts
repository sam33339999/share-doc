import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'

const editor = (page: Page) => page.locator('[data-testid="markdown-editor"] .cm-content')
const treeItem = (page: Page, title: string) =>
  page.locator('[data-testid="tree-item"]').filter({ has: page.locator('.sd-tree-title', { hasText: new RegExp(`^${title}$`) }) })

async function createNote(page: Page, title: string, body = '') {
  await page.getByTestId('new-note').click()
  const t = page.getByTestId('note-title')
  await t.fill(title)
  await t.press('Enter')
  if (body) {
    await editor(page).click()
    await page.keyboard.type(body)
  }
  await expect(treeItem(page, title)).toBeVisible()
}

test('建立筆記，重新整理後內容還在（IndexedDB）', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('workspace-name')).toHaveText('我的工作區')
  await createNote(page, '網頁筆記', '存在瀏覽器裡的內容 ✅')
  await page.waitForTimeout(300)
  await page.reload()
  await expect(page.getByTestId('note-title')).toHaveValue('網頁筆記')
  await expect(editor(page)).toContainText('存在瀏覽器裡的內容 ✅')
})

test('設定頁：版本號、平台、切換主題', async ({ page }) => {
  await page.goto('/')
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  await page.getByTestId('open-settings').click()
  const dialog = page.getByTestId('settings-dialog')
  await expect(dialog.getByTestId('app-version')).toHaveText(`v${version}`)
  await expect(dialog.getByTestId('app-platform')).toHaveText('Web 版')
  await dialog.getByTestId('settings-theme-dark').click()
  await expect(page.locator('html')).toHaveClass(/\bdark\b/)
  await expect(dialog.getByTestId('settings-theme-dark')).toHaveAttribute('aria-checked', 'true')
  await dialog.getByTestId('settings-theme-light').click()
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/)
})

test('Mermaid、[[連結]] 和圖片在瀏覽器裡也能用', async ({ page }) => {
  await page.goto('/')
  await createNote(page, '目標')
  await createNote(page, '首頁', '```mermaid\nflowchart LR\n  A --> B\n```\n\n看 [[目標]]\n')
  await expect(page.getByTestId('mermaid-preview').locator('svg')).toBeVisible()

  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  await editor(page).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'p.png', { type: 'image/png' }))
    // Firefox 不接受用程式建立帶 clipboardData 的 paste 事件，這裡改用拖放（同一條上傳路徑）。
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
  }, png)
  await expect(editor(page)).toContainText(/blob:[0-9a-f]{64}/)
  await page.keyboard.press('Enter')
  await expect.poll(() => page.locator('.cm-sd-image img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)

  await page.locator('.cm-sd-wikilink', { hasText: '目標' }).click()
  await expect(page.getByTestId('note-title')).toHaveValue('目標')
})

test('沒有 CSP 違規（正式建置）', async ({ page }) => {
  const violations: string[] = []
  page.on('console', (m) => {
    if (/Content Security Policy|CSP/i.test(m.text())) violations.push(m.text())
  })
  await page.goto('/')
  await createNote(page, 'csp', '```mermaid\npie\n  "a": 1\n```\n\n')
  await expect(page.getByTestId('mermaid-preview').locator('svg')).toBeVisible()
  expect(violations).toEqual([])
})
