import { expect, test, type Locator, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, settle } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const leftEditor = (page: Page) => page.locator('[data-testid="split-editor"] .cm-content')

async function paste(target: Locator, text: string) {
  await target.click()
  await target.evaluate((el, t) => {
    const dt = new DataTransfer()
    dt.setData('text/plain', t)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, text)
}

/** 某個捲動容器最上面看得到的「第 N 節」。 */
function topSection(page: Page, container: string, selector: string) {
  return page.evaluate(
    ([c, sel]) => {
      const box = document.querySelector(c)!.getBoundingClientRect()
      for (const el of document.querySelectorAll<HTMLElement>(`${c} ${sel}`)) {
        const r = el.getBoundingClientRect()
        const m = /第 (\d+) 節/.exec(el.textContent ?? '')
        if (m && r.bottom > box.top + 2) return Number(m[1])
      }
      return -1
    },
    [container, selector] as const,
  )
}

test('分割模式：左邊原始碼、右邊即時預覽、拖曳分隔線、重開後記住', async () => {
  const { page } = s
  await createNote(page, '分割測試')
  await page.getByTestId('mode-split').click()
  await expect(page.getByTestId('split-view')).toBeVisible()
  await paste(leftEditor(page), '# 標題\n\n```mermaid\nflowchart LR\n  甲 --> 乙\n```\n')
  // 左邊是原始碼：看得到 ``` 和 #
  await expect(leftEditor(page)).toContainText('```mermaid')
  await expect(leftEditor(page)).toContainText('# 標題')
  // 右邊是渲染結果
  const preview = page.getByTestId('split-preview')
  await expect(preview.locator('h1')).toHaveText('標題')
  await expect(preview.getByTestId('preview-mermaid').locator('svg')).toBeVisible()
  // 即時更新
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n新的一段 **粗體**')
  await expect(preview.locator('strong')).toHaveText('粗體')

  // 打字時預覽只更新有變的區塊：標題、圖表、已經載好的圖片不會被換掉重畫（以前整片重設，一直閃）
  await page.keyboard.type('\n\n')
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  await leftEditor(page).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, png)
  const img = preview.locator('.sd-media img')
  await expect(img).toHaveAttribute('src', /^blob:/)
  const mark = () =>
    preview.evaluate((p) => {
      for (const el of p.querySelectorAll('h1, [data-testid="preview-mermaid"], .sd-media img')) (el as unknown as { sdMark: number }).sdMark = 1
    })
  const marked = () =>
    preview.evaluate((p) => [...p.querySelectorAll('h1, [data-testid="preview-mermaid"], .sd-media img')].map((el) => (el as unknown as { sdMark?: number }).sdMark ?? 0))
  await mark()
  await page.keyboard.type(' 圖片後面的字')
  await expect(preview.locator('p').last()).toContainText('圖片後面的字')
  expect(await marked()).toEqual([1, 1, 1])
  // 在最前面多一行（後面每個區塊的行號都變了）也一樣
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('前言')
  await expect(preview.locator('p').first()).toHaveText('前言')
  expect(await marked()).toEqual([1, 1, 1])

  // 拖曳分隔線到 30%
  const box = (await page.getByTestId('split-view').boundingBox())!
  const divider = (await page.getByTestId('split-divider').boundingBox())!
  await page.mouse.move(divider.x + 2, divider.y + 50)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.3, divider.y + 50, { steps: 5 })
  await page.mouse.up()
  const w = (await page.getByTestId('split-editor').boundingBox())!.width
  expect(w / box.width).toBeGreaterThan(0.27)
  expect(w / box.width).toBeLessThan(0.33)

  await settle(page)
  await s.app.close()
  s = await launch(s.userData)
  await expect(s.page.getByTestId('mode-split')).toHaveAttribute('aria-checked', 'true')
  await expect(s.page.getByTestId('split-preview').locator('strong')).toHaveText('粗體')
  const w2 = (await s.page.getByTestId('split-editor').boundingBox())!.width
  const box2 = (await s.page.getByTestId('split-view').boundingBox())!
  expect(Math.abs(w2 / box2.width - 0.3)).toBeLessThan(0.04)
})

test('分割模式：雙向捲動同步', async () => {
  const { page } = s
  await createNote(page, '長文')
  await page.getByTestId('mode-split').click()
  const long = Array.from({ length: 150 }, (_, i) => `## 第 ${i + 1} 節\n\n第 ${i + 1} 節的內容，${'文字'.repeat(20 + (i % 5) * 15)}`).join('\n\n')
  await paste(leftEditor(page), long)
  await page.keyboard.press('ControlOrMeta+Home')
  const preview = page.getByTestId('split-preview')
  await expect(preview.locator('h2')).toHaveCount(150)

  // 左邊捲到大約一半 → 右邊跟著到相同的段落
  await page.locator('[data-testid="split-editor"] .cm-scroller').evaluate((el) => (el.scrollTop = el.scrollHeight * 0.5))
  await page.waitForTimeout(300)
  const left = await topSection(page, '[data-testid="split-editor"] .cm-scroller', '.cm-line')
  await expect.poll(() => topSection(page, '[data-testid="split-preview"]', 'h2, p')).toBeGreaterThan(left - 3)
  expect(await topSection(page, '[data-testid="split-preview"]', 'h2, p')).toBeLessThan(left + 3)

  // 右邊捲到大約 1/4 → 左邊跟著
  await page.waitForTimeout(300)
  await preview.evaluate((el) => (el.scrollTop = el.scrollHeight * 0.25))
  await page.waitForTimeout(300)
  const right = await topSection(page, '[data-testid="split-preview"]', 'h2, p')
  await expect.poll(() => topSection(page, '[data-testid="split-editor"] .cm-scroller', '.cm-line')).toBeGreaterThan(right - 3)
  expect(await topSection(page, '[data-testid="split-editor"] .cm-scroller', '.cm-line')).toBeLessThan(right + 3)

  // 左邊捲到底 → 右邊也到底
  await page.waitForTimeout(300)
  await page.locator('[data-testid="split-editor"] .cm-scroller').evaluate((el) => (el.scrollTop = el.scrollHeight))
  await expect.poll(() => preview.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(5)
})
