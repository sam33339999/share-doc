import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, settle } from './helpers'

// 複習：筆記裡的 `問題 :: 答案`、`{{挖空}}` 是卡片；「複習」頁列出今天要複習幾張，開始複習後翻卡、評分，
// 答「忘了」的同一輪再出現一次；複習完下次的時間排好了，統計跟著變；關掉再打開進度還在。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

test('複習：筆記裡的卡片排進複習頁，翻卡評分後進度留著', async () => {
  let { page } = s
  // 還沒有卡片：說明怎麼做
  await page.getByTestId('open-review').click()
  await expect(page.getByTestId('review-empty')).toBeVisible()
  await expect(page.getByTestId('review-howto')).toContainText('台灣最高的山是{{玉山}}')

  // 程式碼區塊裡的不算
  await createNote(page, '地理', '首都 :: 台北\n最高的山是{{玉山}}\n```\n程式碼 :: 不算\n')
  // 混合模式：分隔和挖空有樣式（游標不在那一行時 {{ }} 藏起來）
  const ed = page.getByTestId('markdown-editor')
  await expect(ed.locator('.cm-sd-card-sep')).toHaveCount(1)
  await expect(ed.locator('.cm-sd-cloze')).toHaveText('玉山')
  await settle(page)

  await page.getByTestId('open-review').click()
  await expect(page.getByTestId('review-tile-due-value')).toHaveText('2')
  await expect(page.getByTestId('review-tile-total-value')).toHaveText('2')
  await expect(page.getByTestId('review-stage-new')).toContainText('2')
  await expect(page.getByTestId('review-kinds')).toHaveText('問答 1 · 挖空 1 · 摘錄 0')
  await expect(page.getByTestId('review-deck')).toHaveCount(1)
  await expect(page.getByTestId('review-curve-empty')).toBeVisible()
  await expect(page.getByTestId('review-start')).toHaveText('開始複習（2）')

  // 第一張：問答，按「記得」
  await page.getByTestId('review-start').click()
  const card = page.getByTestId('review-card')
  await expect(card).toHaveAttribute('data-kind', 'qa')
  await expect(page.getByTestId('review-front')).toContainText('首都')
  await expect(page.getByTestId('review-back')).toBeHidden()
  await page.keyboard.press('Space')
  await expect(page.getByTestId('review-back')).toContainText('台北')
  // 評分越好排得越遠
  await expect(page.getByTestId('review-next-1')).toHaveText('1 天')
  await expect(page.getByTestId('review-next-4')).toHaveText('8 天')
  await page.keyboard.press('3')
  await expect(page.getByTestId('review-progress')).toHaveText('1 / 2')

  // 第二張：挖空，答案先蓋住；按「忘了」→ 這一輪再出現一次
  await expect(card).toHaveAttribute('data-kind', 'cloze')
  await expect(page.getByTestId('review-cloze-blank')).toBeVisible()
  await expect(page.getByTestId('review-front')).not.toContainText('玉山')
  await page.getByTestId('review-reveal').click()
  await expect(page.getByTestId('review-cloze-answer')).toHaveText('玉山')
  await page.getByTestId('review-grade-1').click()
  await expect(page.getByTestId('review-progress')).toHaveText('2 / 2')
  await expect(card).toHaveAttribute('data-retry', 'true')
  await page.getByTestId('review-reveal').click()
  await page.getByTestId('review-grade-3').click()
  await expect(page.getByTestId('review-finished')).toBeVisible()
  await page.getByTestId('review-back-to-dashboard').click()

  // 總覽：今天沒有要複習的了，兩張都在學習中，有連續天數、保留率、遺忘曲線
  const check = async () => {
    await expect(page.getByTestId('review-tile-due-value')).toHaveText('0')
    await expect(page.getByTestId('review-start')).toBeDisabled()
    await expect(page.getByTestId('review-tile-streak-value')).toHaveText('1 天')
    await expect(page.getByTestId('review-tile-retention-value')).toHaveText('50%')
    await expect(page.getByTestId('review-stage-young')).toContainText('2')
    await expect(page.getByTestId('review-curve-chart')).toBeVisible()
    await expect(page.locator('[data-testid="review-activity-day"][data-reviews="2"]')).toHaveCount(1)
    // 明天一張（忘了的）、三天後一張（記得的）
    await expect(page.getByTestId('review-forecast-day').nth(1)).toHaveAttribute('data-count', '1')
    await expect(page.getByTestId('review-forecast-day').nth(3)).toHaveAttribute('data-count', '1')
  }
  await check()
  if (process.env.SD_SHOT) await page.screenshot({ path: process.env.SD_SHOT, fullPage: true })
  await settle(page)

  // 關掉再打開：進度還在
  await s.app.close()
  s = await launch(s.userData)
  page = s.page
  await page.getByTestId('open-review').click()
  await check()
})
