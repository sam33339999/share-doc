import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { settle, treeItem } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

// 檢查沙盒：script 會跑；碰不到 App（parent）和 localStorage；預設連網會被 CSP 擋下
const PAGE = `<h1 id="t">還沒跑</h1>
<p id="r"></p>
<script>
const out = []
try { parent.document.title; out.push('parent-open') } catch (e) { out.push('parent-blocked') }
try { localStorage.setItem('x', '1'); out.push('storage-open') } catch (e) { out.push('storage-blocked') }
document.getElementById('t').textContent = 'JS 有跑'
const r = document.getElementById('r')
r.textContent = out.join(',')
addEventListener('securitypolicyviolation', () => { r.dataset.net = 'blocked' })
const img = new Image()
img.onerror = () => setTimeout(() => { if (!r.dataset.net) r.dataset.net = 'allowed' }, 300)
img.src = 'https://example.invalid/x.png'
</script>`

test('HTML 頁面：分割模式邊寫邊看，預覽在沙盒裡執行（碰不到 App、預設不能連網），連網只在這台裝置打開', async () => {
  const { page } = s
  await page.getByTestId('new-html').click()
  const html = page.getByTestId('html-page')
  await expect(html).toBeVisible()
  // 空的頁面預設是分割模式
  await expect(page.getByTestId('html-mode-split')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('html-empty')).toBeVisible()
  await page.getByTestId('note-title').fill('儀表板')
  await page.getByTestId('note-title').press('Enter')
  await expect(treeItem(page, '儀表板')).toHaveAttribute('data-kind', 'html')

  // 原始碼編輯器拿到焦點；用 insertText 一次貼進去（避免自動補上結尾標籤）
  const source = page.locator('[data-testid="html-source"] .cm-content')
  await expect(source).toBeFocused()
  await page.keyboard.insertText(PAGE)
  const frame = page.frameLocator('[data-testid="html-sandbox"]')
  await expect(frame.locator('#t')).toHaveText('JS 有跑')
  await expect(frame.locator('#r')).toHaveText('parent-blocked,storage-blocked')
  await expect(frame.locator('#r')).toHaveAttribute('data-net', 'blocked')
  await expect(page.getByTestId('html-sandbox')).toHaveAttribute('data-network', 'offline')

  // 改原始碼：預覽跟著更新
  await source.click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.insertText('<h2 id="top">新的標題</h2>\n')
  await expect(frame.locator('#top')).toHaveText('新的標題')
  await expect(frame.locator('#t')).toHaveText('JS 有跑')

  // 預覽模式：只剩沙盒
  await page.getByTestId('html-mode-preview').click()
  await expect(page.getByTestId('html-source')).toHaveCount(0)
  await expect(frame.locator('#top')).toHaveText('新的標題')

  // 打開連網：換成允許 https 的外殼，CSP 不再擋
  await page.getByTestId('html-network').click()
  await expect(page.getByTestId('html-network')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('html-sandbox')).toHaveAttribute('data-network', 'network')
  await expect(frame.locator('#r')).toHaveAttribute('data-net', 'allowed', { timeout: 15_000 })
  await expect(frame.locator('#r')).toHaveText('parent-blocked,storage-blocked')

  // App 本身沒被動到
  expect(await page.evaluate(() => localStorage.getItem('x'))).toBeNull()

  // 換頁再回來：記得預覽模式和連網設定，內容還在
  await page.getByTestId('new-note').click()
  await expect(page.getByTestId('note-page')).toBeVisible()
  await settle(page)
  await treeItem(page, '儀表板').click()
  await expect(page.getByTestId('html-mode-preview')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('html-sandbox')).toHaveAttribute('data-network', 'network')
  await expect(frame.locator('#top')).toHaveText('新的標題')

  // 原始碼模式：沒有預覽
  await page.getByTestId('html-mode-source').click()
  await expect(page.getByTestId('html-sandbox')).toHaveCount(0)
  await expect(page.locator('[data-testid="html-source"] .cm-content')).toContainText('新的標題')
})

test('HTML 頁面：搜尋找得到看得到的文字，版本歷史的內容也在沙盒裡顯示', async () => {
  const { page } = s
  await page.getByTestId('new-html').click()
  await page.getByTestId('note-title').fill('季報')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.insertText('<h1>營收成長</h1><script>document.body.dataset.ran = "yes"</script>')
  await expect(page.frameLocator('[data-testid="html-sandbox"]').locator('body')).toHaveAttribute('data-ran', 'yes')
  await settle(page)

  await page.keyboard.press('ControlOrMeta+Shift+F')
  await page.getByTestId('search-input').fill('營收')
  await expect(page.getByTestId('search-hit').first()).toContainText('季報')
  await page.getByTestId('search-input').fill('dataset')
  await expect(page.getByTestId('search-hit')).toHaveCount(0)
  await page.keyboard.press('Escape')

  await page.getByTestId('history-button').click()
  const dialog = page.getByTestId('history-dialog')
  await dialog.getByTestId('history-save').click()
  await dialog.getByTestId('history-view-content').click()
  await expect(dialog.frameLocator('[data-testid="html-sandbox"]').locator('h1')).toHaveText('營收成長')
})
