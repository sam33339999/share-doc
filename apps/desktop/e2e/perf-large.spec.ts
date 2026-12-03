import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import type { ElectronApplication } from '@playwright/test'
import { cleanup, launch } from './fixtures'
import { editor, treeItem } from './helpers'

// 大型工作區的效能（roadmap 第 10 項）：匯入 10,000 篇筆記 + 20 個資料庫 × 250 列，量常用操作的時間，
// 以及畫面（renderer）和 main process 卡住的最長時間。Rust（napi）在 main process 同步執行，main 卡住時鍵盤、滑鼠事件也送不進畫面。
// 平常不跑：`SD_PERF=1 npx playwright test perf-large`。印出數字、檢查寬鬆的上限（明顯壞掉才失敗）。
test.skip(!process.env.SD_PERF, '設 SD_PERF=1 才跑')
test.setTimeout(600_000)

const FOLDERS = 100
const PER_FOLDER = 95
const ROOT_NOTES = 500
const DBS = 20
const ROWS = 250

function generate(): string {
  const root = mkdtempSync(join(tmpdir(), 'sd-perf-'))
  const body = (i: number) =>
    `# 筆記 ${i}\n\n` +
    Array.from({ length: 8 }, (_, p) => `第 ${p} 段：今天討論了專案的進度和預算，milestone ${i}-${p}。連到 [[筆記 ${(i * 7 + p) % 10000}]]。\n\n`).join('') +
    (i % 10 === 0 ? `- [ ] 追蹤 ${i}\n` : '')
  let n = 0
  for (let f = 0; f < FOLDERS; f++) {
    const dir = join(root, `資料夾 ${String(f).padStart(3, '0')}`)
    mkdirSync(dir)
    for (let i = 0; i < PER_FOLDER; i++, n++) writeFileSync(join(dir, `筆記 ${n}.md`), body(n))
  }
  for (let i = 0; i < ROOT_NOTES; i++, n++) writeFileSync(join(root, `筆記 ${n}.md`), body(n))
  for (let d = 0; d < DBS; d++) {
    const dir = join(root, `資料庫 ${d}`)
    mkdirSync(dir)
    const props = [
      { id: 'title', name: '名稱', type: 'title', order: 'a0' },
      { id: 'due', name: '到期', type: 'date', order: 'a1' },
      { id: 'done', name: '完成', type: 'checkbox', order: 'a2' },
    ]
    writeFileSync(join(dir, '_database.yaml'), JSON.stringify({ version: 1, props, views: [{ id: 'v', name: '表格', type: 'table', order: 'a0' }] }))
    for (let r = 0; r < ROWS; r++) {
      writeFileSync(join(dir, `任務 ${d}-${r}.md`), `---\n"到期": "2026-12-${String((r % 28) + 1).padStart(2, '0')}"\n"完成": ${r % 3 === 0}\n---\n\n正文 ${r}`)
    }
  }
  return root
}

/** 主執行緒卡住的時間：PerformanceObserver 的 longtask（> 50ms）。 */
async function watchLongTasks(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __long: number[]; __obs?: PerformanceObserver }
    w.__long = []
    w.__obs?.disconnect()
    w.__obs = new PerformanceObserver((l) => l.getEntries().forEach((e) => w.__long.push(e.duration)))
    w.__obs.observe({ type: 'longtask', buffered: false })
  })
}
const longTasks = (page: Page) => page.evaluate(() => (window as unknown as { __long: number[] }).__long.slice())

/** main process 卡住的時間：每 10ms 的計時器晚了多久。 */
async function watchMain(app: ElectronApplication) {
  await app.evaluate(() => {
    const g = globalThis as unknown as { __lag: number; __lagTimer?: ReturnType<typeof setInterval> }
    g.__lag = 0
    if (g.__lagTimer) clearInterval(g.__lagTimer)
    let last = Date.now()
    g.__lagTimer = setInterval(() => {
      const now = Date.now()
      g.__lag = Math.max(g.__lag, now - last - 10)
      last = now
    }, 10)
  })
}
const mainLag = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __lag: number }).__lag)

const results: { 操作: string; 時間ms: number; 畫面卡住ms: number; main卡住ms: number }[] = []
async function measure(s: { page: Page; app: ElectronApplication }, label: string, budgetMs: number, f: () => Promise<unknown>) {
  await watchLongTasks(s.page)
  await watchMain(s.app)
  const t = Date.now()
  await f()
  const took = Date.now() - t
  const worst = Math.round(Math.max(0, ...(await longTasks(s.page))))
  const main = await mainLag(s.app)
  results.push({ 操作: label, 時間ms: took, 畫面卡住ms: worst, main卡住ms: main })
  console.log(`${label.padEnd(28)} ${String(took).padStart(7)} ms   畫面卡住 ${worst} ms   main 卡住 ${main} ms`)
  expect(took, label).toBeLessThan(budgetMs)
}

test('10,000 篇筆記的工作區', async () => {
  const dir = generate()
  const s = await launch(undefined, { SD_TEST_IMPORT_DIR: dir })
  const { page } = s
  try {
    await page.getByTestId('workspace-switcher').click()
    await measure(s, '匯入', 300_000, async () => {
      await page.getByTestId('import-workspace').click()
      await expect(page.getByText(/已匯入：/)).toBeVisible({ timeout: 300_000 })
    })
    await measure(s, '側欄出現', 30_000, () => expect(treeItem(page, '資料夾 050')).toBeVisible({ timeout: 30_000 }))
    await page.waitForTimeout(2000)
    await measure(s, '閒置 3 秒', 10_000, () => page.waitForTimeout(3000))
    await measure(s, '展開資料夾（95 篇）', 10_000, async () => {
      await treeItem(page, '資料夾 050').click()
      await expect(treeItem(page, '筆記 4750')).toBeVisible()
    })
    await measure(s, '從側欄打開筆記', 10_000, async () => {
      await treeItem(page, '筆記 4750').click()
      await expect(editor(page)).toContainText('筆記 4750')
    })
    await measure(s, '點正文', 10_000, () => editor(page).click())
    await measure(s, '打字 40 個字', 20_000, async () => {
      await page.keyboard.press('ControlOrMeta+End')
      await page.keyboard.type('新的一段文字 typing latency test 0123456789')
      await expect(editor(page)).toContainText('latency test 0123456789')
    })
    await measure(s, '改標題（打 6 個字）', 20_000, async () => {
      await page.getByTestId('note-title').click()
      await page.keyboard.press('End')
      await page.keyboard.type(' 改過的')
      await expect(treeItem(page, '筆記 4750 改過的')).toBeVisible()
    })
    await measure(s, '快速切換', 10_000, async () => {
      await page.keyboard.press('ControlOrMeta+p')
      await page.getByTestId('switcher-input').fill('筆記 9876')
      await expect(page.getByTestId('switcher-item').first()).toContainText('筆記 9876')
      await page.keyboard.press('Enter')
      await expect(page.getByTestId('note-title')).toHaveValue('筆記 9876')
    })
    await measure(s, '全文搜尋', 20_000, async () => {
      await page.getByTestId('open-search').click()
      await page.getByTestId('search-input').fill('預算')
      await expect(page.getByTestId('search-hit').first()).toBeVisible({ timeout: 20_000 })
      await page.keyboard.press('Escape')
    })
    await measure(s, '打開資料庫（250 列）', 10_000, async () => {
      await treeItem(page, '資料庫 3').click()
      await expect(page.getByTestId('table-row').first()).toBeVisible()
    })
    await measure(s, '我的任務', 20_000, async () => {
      await page.getByTestId('open-my-tasks').click()
      await expect(page.getByTestId('my-tasks-page')).toBeVisible()
    })
  } finally {
    console.table(results)
    await s.app.close()
    cleanup(s.userData)
    cleanup(dir)
  }
})
