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
  await dialog.getByTestId('settings-nav-about').click()
  await expect(dialog.getByTestId('app-version')).toHaveText(`v${version}`)
  await expect(dialog.getByTestId('app-platform')).toHaveText('Web 版')
  // 左側大項目、右側 tab：換到「個人化 › 外觀」
  await dialog.getByTestId('settings-nav-personal').click()
  await dialog.getByTestId('settings-tab-appearance').click()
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

test('網址記著開的頁面：上一頁、重新整理、貼上網址、在新分頁開啟', async ({ page, context }) => {
  await page.goto('/')
  await createNote(page, '甲', '甲的內容')
  await createNote(page, '乙')
  await treeItem(page, '甲').click()
  await expect(page).toHaveURL(/#\/[^/]+\/[^/]+$/)
  const urlA = page.url()
  await treeItem(page, '乙').click()
  await expect(page).not.toHaveURL(urlA)
  await page.goBack()
  await expect(page.getByTestId('note-title')).toHaveValue('甲')
  await expect(page).toHaveTitle('甲 - share-doc')

  await treeItem(page, '乙').click()
  await page.waitForTimeout(300)
  await page.reload()
  await expect(page.getByTestId('note-title')).toHaveValue('乙')

  // 把網址貼到新分頁
  const other = await context.newPage()
  await other.goto(urlA)
  await expect(other.getByTestId('note-title')).toHaveValue('甲')
  await expect(editor(other)).toContainText('甲的內容')
  await other.close()

  // 右鍵 → 在新分頁開啟
  await treeItem(page, '甲').click({ button: 'right' })
  const [tab] = await Promise.all([context.waitForEvent('page'), page.getByTestId('tree-open-window').click()])
  await expect(tab.getByTestId('note-title')).toHaveValue('甲')
  await expect(page.getByTestId('note-title')).toHaveValue('乙')
})

test('版本歷史：存在 IndexedDB，重新整理後還在，可以還原', async ({ page }) => {
  await page.goto('/')
  const dialog = page.getByTestId('history-dialog')
  const items = dialog.getByTestId('history-item')
  await createNote(page, '有歷史的筆記', '原本的內容')
  await page.waitForTimeout(300)
  await page.getByTestId('history-button').click()
  await dialog.getByTestId('history-save').click()
  await expect(items).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' 改過了')
  await page.waitForTimeout(300)

  await page.reload()
  await expect(editor(page)).toContainText('原本的內容 改過了')
  await page.getByTestId('history-button').click()
  await expect(items).toHaveCount(1)
  await expect(dialog.locator('[data-diff="add"]')).toContainText('改過了')
  await dialog.getByTestId('history-restore').click()
  await expect(dialog).toBeHidden()
  await expect(editor(page)).toHaveText('原本的內容')
  await page.getByTestId('history-button').click()
  await expect(items).toHaveCount(2)
  await expect(items.first()).toHaveAttribute('data-kind', 'restore')
})

test('書架只有桌面版有：Web 版沒有入口，網址寫了書架也不顯示', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('workspace-name')).toHaveText('我的工作區')
  await expect(page.getByTestId('open-my-tasks')).toBeVisible()
  await expect(page.getByTestId('open-books')).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('書架')
  await expect(page.getByTestId('palette-item').filter({ hasText: '打開書架' })).toHaveCount(0)
  await page.keyboard.press('Escape')

  await page.evaluate(() => (location.hash = `${location.hash.split('/').slice(0, 2).join('/')}/${encodeURIComponent(':books')}`))
  await expect(page.getByTestId('books-page')).toHaveCount(0)
  await page.evaluate(() => (location.hash = `${location.hash.split('/').slice(0, 2).join('/')}/${encodeURIComponent(`:book:${'0'.repeat(64)}`)}`))
  await expect(page.getByTestId('book-missing')).toHaveCount(0)
  await expect(page.getByTestId('book-reader')).toHaveCount(0)
})

test('複習：Web 版也找得到筆記裡的卡片，複習後重新整理進度還在', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('workspace-name')).toHaveText('我的工作區')
  await createNote(page, '單字', 'ephemeral :: 短暫的')
  await page.waitForTimeout(300)
  await page.getByTestId('open-review').click()
  await expect(page.getByTestId('review-start')).toHaveText('開始複習（1）')
  await page.getByTestId('review-start').click()
  await page.getByTestId('review-reveal').click()
  await expect(page.getByTestId('review-back')).toContainText('短暫的')
  await page.getByTestId('review-grade-3').click()
  await expect(page.getByTestId('review-finished')).toBeVisible()
  await page.waitForTimeout(300)
  await page.reload()
  await page.getByTestId('open-review').click()
  await expect(page.getByTestId('review-tile-due-value')).toHaveText('0')
  await expect(page.getByTestId('review-tile-streak-value')).toHaveText('1 天')
})
