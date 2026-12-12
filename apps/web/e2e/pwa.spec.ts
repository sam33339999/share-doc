import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

// 裝到手機主畫面（PWA）：有 manifest 和圖示；service worker 讓 App 沒有網路也打得開（資料本來就在這台裝置）。
// 其他測試把 service worker 擋掉（playwright.config.ts），這裡打開。離線的部分只在 Chromium 跑：
// Playwright 的 setOffline 在 Firefox / WebKit 不會擋 service worker 自己發的請求，測不準。
test.use({ serviceWorkers: 'allow' })

const editor = '[data-testid="markdown-editor"] .cm-content'

test('manifest：名稱、獨立視窗、圖示都抓得到', async ({ page, request }) => {
  await page.goto('/')
  const href = await page.locator('link[rel="manifest"]').getAttribute('href')
  expect(href).toBe('/manifest.webmanifest')
  const manifest = (await (await request.get(href!)).json()) as { name: string; display: string; start_url: string; icons: { src: string; sizes: string; purpose: string }[] }
  expect(manifest.name).toBe('share-doc')
  expect(manifest.display).toBe('standalone')
  expect(manifest.start_url).toBe('/')
  expect(manifest.icons.map((i) => i.purpose).sort()).toEqual(['any', 'any', 'maskable'])
  for (const icon of manifest.icons) {
    const res = await request.get(icon.src)
    expect(res.ok(), icon.src).toBe(true)
    expect(res.headers()['content-type']).toContain('image/png')
  }
  // 畫面延伸到瀏海後面、鍵盤打開時版面跟著縮：手機版面靠這兩個設定
  const viewport = await page.locator('meta[name="viewport"]').getAttribute('content')
  expect(viewport).toContain('viewport-fit=cover')
  expect(viewport).toContain('interactive-widget=resizes-content')
})

test('sw.js 預先快取的檔案都存在，而且包含主程式、樣式、wasm、資料庫頁面', async ({ request }) => {
  const sw = await (await request.get('/sw.js')).text()
  const list = JSON.parse(/const PRECACHE = (\[.*?\])\n/.exec(sw)![1]!) as string[]
  expect(list).toContain('/')
  expect(list).toContain('/manifest.webmanifest')
  expect(list).toContain('/sandbox.html')
  for (const pattern of [/^\/assets\/index-.+\.js$/, /^\/assets\/index-.+\.css$/, /\.wasm$/, /^\/assets\/DatabasePage-.+\.js$/]) {
    expect(list.some((f) => pattern.test(f)), String(pattern)).toBe(true)
  }
  // 首頁用到的主程式和樣式一定在清單裡（不然第一次離線打開是白畫面）
  const html = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8')
  for (const m of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) expect(list, m[1]).toContain(m[1])
  for (const f of list) expect((await request.get(f)).ok(), f).toBe(true)
  // 佔位字串都換掉了
  expect(sw).not.toContain('= __SD_PRECACHE__')
  expect(/const CACHE = "sd-[0-9a-f]{12}"/.test(sw)).toBe(true)
})

test('沒有網路也打得開：之前寫的筆記還在，還能繼續寫、打開資料庫', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'chromium', '離線模擬只有 Chromium 會擋 service worker 的請求')
  await page.goto('/')
  await page.getByTestId('new-note').click()
  await page.getByTestId('note-title').fill('離線筆記')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.type('上線時寫的')
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  // 等 service worker 裝好、接手這一頁
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
    if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }))
  })
  await page.waitForTimeout(300)

  await context.setOffline(true)
  await page.reload()
  // 上次開的是資料庫：延後載入的資料庫頁面也在快取裡
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.locator('[data-testid="tree-item"]', { hasText: '離線筆記' }).click()
  await expect(page.getByTestId('note-title')).toHaveValue('離線筆記')
  await expect(page.locator(editor)).toContainText('上線時寫的')
  await page.locator(editor).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('，離線時接著寫')
  await page.waitForTimeout(300)
  await page.reload()
  await expect(page.locator(editor)).toContainText('上線時寫的，離線時接著寫')
})
