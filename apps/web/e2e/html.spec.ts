import { expect, test } from '@playwright/test'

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
