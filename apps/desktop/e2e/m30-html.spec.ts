import { expect, test, type Locator } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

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

test('HTML 頁面嵌入筆記：/ 選單插入 ![[頁面]]，混合、分割、預覽模式都在沙盒裡顯示，頁面改了跟著更新', async () => {
  const { page } = s
  await page.getByTestId('new-html').click()
  await page.getByTestId('note-title').fill('儀表板')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.insertText('<h1 id="t">第一版</h1>')
  await settle(page)

  await createNote(page, '週報')
  await editor(page).click()
  await page.keyboard.type('本週數字：\n\n/embed')
  const selected = page.locator('.cm-tooltip-autocomplete [aria-selected="true"]')
  await expect(selected).toContainText('嵌入頁面')
  await page.waitForTimeout(150) // CodeMirror 會忽略選單剛更新 75ms 內的 Enter
  await page.keyboard.press('Enter')
  // 接著列出能嵌入的頁面（筆記和 HTML 頁面；新工作區的「開始使用」也算），打字篩選
  await expect(page.locator('.cm-tooltip-autocomplete li')).toHaveCount(3)
  await page.keyboard.type('儀表')
  await expect(page.locator('.cm-tooltip-autocomplete li')).toHaveCount(1)
  await expect(selected).toContainText('儀表板')
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  await expect(editor(page)).toContainText('![[儀表板]]')

  // 混合模式：游標離開那一行就顯示嵌入的頁面
  await page.getByTestId('note-title').click()
  const embed = (scope: Locator) => scope.locator('[data-testid="embed"][data-embed="儀表板"]')
  const content = (scope: Locator) => embed(scope).frameLocator('[data-testid="html-sandbox"]').locator('#t')
  await expect(content(page.getByTestId('note-page'))).toHaveText('第一版')

  for (const mode of ['split', 'preview']) {
    await page.getByTestId(`mode-${mode}`).click()
    await expect(content(page.getByTestId('markdown-preview')), `${mode} 模式的預覽`).toHaveText('第一版')
  }

  // 改 HTML 頁面，回到筆記看到新的內容
  await embed(page.getByTestId('markdown-preview')).locator('.sd-embed-head a').click()
  await expect(page.getByTestId('html-page')).toBeVisible()
  await page.getByTestId('html-mode-source').click()
  await page.locator('[data-testid="html-source"] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('<h1 id="t">第二版</h1>')
  await settle(page)
  await treeItem(page, '週報').click()
  await expect(content(page.getByTestId('markdown-preview'))).toHaveText('第二版')

  // 嵌入自己：不會無限循環，顯示說明
  await page.getByTestId('mode-hybrid').click()
  await editor(page).locator('.cm-line').first().click() // 編輯器中間是嵌入的 iframe，點第一行才會在編輯器裡
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText('\n\n![[週報]]\n')
  await page.getByTestId('note-title').click()
  await expect(page.locator('[data-embed="週報"] [data-testid="embed-notice"]')).toContainText('避免無限循環')
})

test('嵌入的 HTML 頁面：預設高度跟著內容，拖曳把手改成固定高度，雙擊回到自動', async () => {
  const { page } = s
  await page.getByTestId('new-html').click()
  await page.getByTestId('note-title').fill('長頁')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.insertText('<div id="t" style="height: 500px; background: #eef">高的內容</div>')
  await settle(page)

  await createNote(page, '週報')
  await editor(page).click()
  await page.keyboard.insertText('開頭\n\n![[長頁]]\n\n結尾')
  await page.getByTestId('note-title').click()
  await page.getByTestId('mode-preview').click()
  const preview = page.getByTestId('markdown-preview')
  const embed = preview.locator('[data-testid="embed"][data-embed="長頁"]')
  const box = embed.locator('.sd-embed-content')
  const height = () => box.evaluate((el) => el.getBoundingClientRect().height)
  await expect(embed.frameLocator('[data-testid="html-sandbox"]').locator('#t')).toHaveText('高的內容')

  // 自動高度：整個內容都看得到（500px 加上 body 的 margin），不是固定的預設高度
  await expect.poll(height, { message: '高度跟著內容' }).toBeGreaterThanOrEqual(500)
  expect(await height()).toBeLessThan(560)

  // 內容變短，框跟著變矮
  await embed.locator('.sd-embed-head a').click()
  await page.getByTestId('html-mode-source').click()
  await page.locator('[data-testid="html-source"] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText('<div id="t" style="height: 120px">短的內容</div>')
  await settle(page)
  await treeItem(page, '週報').click()
  await expect(embed.frameLocator('[data-testid="html-sandbox"]').locator('#t')).toHaveText('短的內容')
  await expect.poll(height, { message: '內容變短，框跟著變矮' }).toBeLessThan(200)

  // 拖曳底部的把手：寫回固定高度，拖曳時顯示數字
  await embed.hover()
  const handle = embed.getByTestId('embed-resize')
  await expect(handle).toBeVisible()
  await expect(handle).toHaveAttribute('title', /拖曳調整高度/)
  const h = (await handle.boundingBox())!
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2 + 150, { steps: 5 })
  await expect(embed).toHaveAttribute('data-resize-height', /^\d+$/)
  await page.mouse.up()
  await expect(embed).toHaveAttribute('data-height', /^\d+$/)
  const fixed = Number(await embed.getAttribute('data-height'))
  expect(fixed).toBeGreaterThan(220)
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toContainText(`![[長頁|${fixed}]]`)

  // 雙擊把手：拿掉高度，回到自動
  await page.getByTestId('mode-preview').click()
  await embed.hover()
  await embed.getByTestId('embed-resize').dblclick()
  await expect(embed).not.toHaveAttribute('data-height')
  await expect.poll(height).toBeLessThan(200)
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toContainText('![[長頁]]')
  await expect(editor(page)).not.toContainText('![[長頁|')
})

test('表格裡的嵌入：高度寫成 \\|，表格不會壞；標題列的高度選單', async () => {
  const { page } = s
  await page.getByTestId('new-html').click()
  await page.getByTestId('note-title').fill('小圖')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.insertText('<p id="t">表格裡的頁面</p>')
  await settle(page)

  await createNote(page, '表格')
  await editor(page).click()
  await page.keyboard.insertText('開頭\n\n| 名稱 | 內容 |\n| --- | --- |\n| 甲 | ![[小圖]] |\n\n結尾')
  await page.getByTestId('note-title').click()
  const cell = page.locator('.cm-sd-table td').nth(1)
  const embed = cell.locator('[data-testid="embed"][data-embed="小圖"]')
  await expect(embed.frameLocator('[data-testid="html-sandbox"]').locator('#t')).toHaveText('表格裡的頁面')

  // 高度選單選「大」：寫成 \|640，表格還是兩欄
  await embed.getByTestId('embed-size').selectOption('640')
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toContainText('| 甲 | ![[小圖\\|640]] |')
  await page.getByTestId('mode-preview').click()
  const preview = page.getByTestId('markdown-preview')
  await expect(preview.locator('tbody tr').first().locator('td')).toHaveCount(2)
  const pEmbed = preview.locator('td [data-testid="embed"][data-embed="小圖"]')
  await expect(pEmbed).toHaveAttribute('data-height', '640')
  await expect(pEmbed.getByTestId('embed-size')).toHaveValue('640')

  // 預覽裡拖曳把手：一樣寫成 \|
  // 把手本身捲到畫面中間（框有 640px 高，捲框的話視窗矮一點時把手會在畫面外面，例如 Windows）
  const handle = pEmbed.getByTestId('embed-resize')
  await handle.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const h = (await handle.boundingBox())!
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2 - 200, { steps: 5 })
  await page.mouse.up()
  await expect(pEmbed).toHaveAttribute('data-height', /^4\d\d$/)
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toContainText(/\| 甲 \| !\[\[小圖\\\|4\d\d\]\] \|/)
})
