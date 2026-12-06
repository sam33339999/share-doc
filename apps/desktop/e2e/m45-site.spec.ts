import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { treeItem } from './helpers'
import { siteZip } from './site-zip'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

test('HTML 頁面上傳一包 zip：選入口，樣式、ES module、圖片、fetch 都載得到；點連結換到這包裡的另一頁；檔案清單可以點開看', async () => {
  const { page } = s
  await page.getByTestId('new-html').click()
  await page.getByTestId('note-title').fill('展示')
  await page.getByTestId('note-title').press('Enter')

  await page.getByTestId('site-button').click()
  await page.getByTestId('site-input').setInputFiles(siteZip())
  // 兩個 HTML：問哪個是入口，index.html 排第一個、預設選它
  const options = page.getByTestId('site-entry-option')
  await expect(options).toHaveText(['index.html', 'pages/about.html'])
  await expect(options.first()).toHaveAttribute('aria-checked', 'true')
  await page.getByTestId('site-entry-confirm').click()

  // 檔案清單：包在外面的資料夾和 __MACOSX 拿掉了；點開看原始碼
  const files = page.getByTestId('site-file')
  await expect(files).toHaveCount(6)
  await expect(page.getByTestId('site-button')).toHaveText('檔案（7）')
  await page.locator('[data-testid="site-file"][data-path="js/app.js"]').click()
  await expect(page.getByTestId('site-source')).toContainText(`import { name } from './lib/name.js'`)
  await expect(page.locator('[data-testid="site-file"][data-path="img/dot.png"]')).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('site-dialog')).toHaveCount(0)

  // 入口變成原始碼（可以繼續編輯），預覽在沙盒裡跑
  await page.getByTestId('html-mode-split').click()
  await expect(page.locator('[data-testid="html-source"] .cm-content')).toContainText('<script type="module" src="./js/app.js">')
  const frame = page.frameLocator('[data-testid="html-sandbox"]')
  await expect(frame.locator('#t')).toHaveText('hello bundle')
  await expect(frame.locator('#d')).toHaveText('fetched url("blob')
  await expect(frame.locator('#img')).toHaveText('img 1')
  await expect(frame.locator('#t')).toHaveCSS('color', 'rgb(1, 2, 3)')
  expect(await frame.locator('#logo').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1)
  await expect(page.getByTestId('html-sandbox')).toHaveAttribute('data-network', 'offline')

  // 改入口的原始碼：預覽跟著更新，檔案還是載得到
  await page.locator('[data-testid="html-source"] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText('\n<p id="extra">多一行</p>')
  await expect(frame.locator('#extra')).toHaveText('多一行')
  await expect(frame.locator('#t')).toHaveText('hello bundle')

  // 點連到另一頁的連結：換成那一頁，上面多一條可以回入口的列；那一頁的連結也回得來
  await frame.locator('#go').click()
  await expect(page.getByTestId('site-page')).toHaveText('pages/about.html')
  await expect(frame.locator('#about')).toHaveText('關於')
  await frame.locator('#home').click()
  await expect(page.getByTestId('site-page')).toHaveCount(0)
  await expect(frame.locator('#t')).toHaveText('hello bundle')
  await frame.locator('#go').click()
  await expect(frame.locator('#about')).toHaveText('關於')
  await page.getByTestId('site-back').click()
  await expect(frame.locator('#t')).toHaveText('hello bundle')

  // 重開 App：檔案和入口都還在
  await page.getByTestId('html-mode-preview').click()
  await s.app.close()
  s = await launch(s.userData)
  await treeItem(s.page, '展示').click()
  const again = s.page.frameLocator('[data-testid="html-sandbox"]')
  await expect(again.locator('#t')).toHaveText('hello bundle')
  await expect(again.locator('#d')).toHaveText('fetched url("blob')

  // 移除附帶的檔案：原始碼還在，相對路徑載不到了
  await s.page.getByTestId('site-button').click()
  await s.page.getByTestId('site-remove').click()
  await expect(s.page.getByTestId('site-files')).toHaveCount(0)
  await s.page.keyboard.press('Escape')
  await expect(s.page.getByTestId('site-button')).toHaveText('檔案')
  await expect(again.locator('#t')).toHaveText('等 JS')
})

test('不能用的 zip：說明原因，頁面不變', async () => {
  const { page } = s
  await page.getByTestId('new-html').click()
  await page.getByTestId('site-button').click()
  await page.getByTestId('site-input').setInputFiles({ name: 'x.zip', mimeType: 'application/zip', buffer: Buffer.from('not a zip') })
  await expect(page.getByText('這個檔案打不開，請確認它是 zip 壓縮檔。')).toBeVisible()
  await expect(page.getByTestId('site-files')).toHaveCount(0)
  await expect(page.getByTestId('site-upload')).toBeEnabled()
})
