import { expect, test } from '@playwright/test'
import { siteZip } from '../../desktop/e2e/site-zip'

// Web 版的 CSP 也要讓沙盒的外殼（sandbox.html）載得進來，三種瀏覽器都要跑得動 document.write 的內容
test('HTML 頁面：沙盒裡的 script 會跑，碰不到 App，不能把框架導覽到外面的網站', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('workspace-name')).toHaveText('我的工作區')
  await page.getByTestId('new-html').click()
  await page.getByTestId('note-title').fill('小工具')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.insertText(`<p id="r"></p><a id="go" href="https://example.invalid/">出去</a>
<script>
const out = []
try { parent.document.title; out.push('parent-open') } catch (e) { out.push('parent-blocked') }
try { localStorage.setItem('x', '1'); out.push('storage-open') } catch (e) { out.push('storage-blocked') }
document.getElementById('r').textContent = out.join(',')
</script>`)
  const frame = page.frameLocator('[data-testid="html-sandbox"]')
  await expect(frame.locator('#r')).toHaveText('parent-blocked,storage-blocked')
  expect(await page.evaluate(() => localStorage.getItem('x'))).toBeNull()

  // 點連結：框架不能離開沙盒外殼（App 的 CSP frame-src 'self' 擋下）
  await frame.locator('#go').click()
  await page.waitForTimeout(500)
  const src = await page.getByTestId('html-sandbox').getAttribute('src')
  expect(src).toMatch(/\/sandbox\.html$/)
  const urls = page.frames().map((f) => f.url())
  expect(urls.some((u) => u.includes('example.invalid'))).toBe(false)

  // 重新整理：HTML 頁面和內容還在；沒選過顯示方式、已經有內容的頁面打開是預覽
  await page.waitForTimeout(300)
  await page.reload()
  await expect(page.getByTestId('html-page')).toBeVisible()
  await expect(page.getByTestId('html-mode-preview')).toHaveAttribute('aria-checked', 'true')
  await expect(page.frameLocator('[data-testid="html-sandbox"]').locator('#r')).toHaveText('parent-blocked,storage-blocked')
})

// 嵌入到筆記裡的 HTML 頁面高度跟著內容：外殼在 document.write 之後回報高度，三種瀏覽器都要收得到
test('嵌入的 HTML 頁面：高度跟著內容', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('workspace-name')).toHaveText('我的工作區')
  await page.getByTestId('new-html').click()
  await page.getByTestId('note-title').fill('長頁')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.insertText('<div id="t" style="height: 500px">高的內容</div>')
  await page.waitForTimeout(300)

  await page.getByTestId('new-note').click()
  await page.getByTestId('note-title').fill('週報')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.insertText('開頭\n\n![[長頁]]\n\n結尾')
  await page.getByTestId('note-title').click()
  const embed = page.locator('[data-testid="embed"][data-embed="長頁"]')
  await expect(embed.frameLocator('[data-testid="html-sandbox"]').locator('#t')).toHaveText('高的內容')
  const box = embed.locator('.sd-embed-content')
  await expect.poll(() => box.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(500)
})

// 上傳一包 zip：檔案在沙盒裡變成 blob: 網址。不透明來源能不能載入自己建的 blob:（script、樣式、圖片、fetch、ES module）每個瀏覽器都要確認
test('HTML 頁面上傳一包 zip：樣式、ES module、圖片、fetch 都載得到，點連結換到這包裡的另一頁', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('workspace-name')).toHaveText('我的工作區')
  await page.getByTestId('new-html').click()
  await page.getByTestId('site-button').click()
  await page.getByTestId('site-input').setInputFiles(siteZip())
  await expect(page.getByTestId('site-entry-option')).toHaveText(['index.html', 'pages/about.html'])
  await page.getByTestId('site-entry-confirm').click()
  await expect(page.getByTestId('site-file')).toHaveCount(6)
  await page.keyboard.press('Escape')

  const frame = page.frameLocator('[data-testid="html-sandbox"]')
  await expect(frame.locator('#t')).toHaveText('hello bundle')
  await expect(frame.locator('#d')).toHaveText('fetched url("blob')
  await expect(frame.locator('#img')).toHaveText('img 1')
  await expect(frame.locator('#t')).toHaveCSS('color', 'rgb(1, 2, 3)')
  expect(await frame.locator('#logo').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)

  await frame.locator('#go').click()
  await expect(page.getByTestId('site-page')).toHaveText('pages/about.html')
  await expect(frame.locator('#about')).toHaveText('關於')
  await frame.locator('#home').click()
  await expect(frame.locator('#t')).toHaveText('hello bundle')

  // 重新整理：檔案存在這個瀏覽器裡，還在
  await page.waitForTimeout(300)
  await page.reload()
  await expect(page.frameLocator('[data-testid="html-sandbox"]').locator('#t')).toHaveText('hello bundle')
})
