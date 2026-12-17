import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor } from './helpers'

// 在這一頁裡尋找（Ctrl+F／⌘F）：每個模式都找得到。模式清單從畫面上的模式切換讀出來（跟 m19 一樣，以後加新模式也會被測到）。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const count = (page: Page) => page.getByTestId('page-find-count')
/** 目前標出來的字：全部符合的有幾筆（畫面上畫出來的）、目前這一筆的文字。 */
const highlights = (page: Page) =>
  page.evaluate(() => {
    const reg = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights
    return { all: reg.get('sd-find')?.size ?? 0, current: [...(reg.get('sd-find-current') ?? [])].map((r) => r.toString()).join('|') }
  })

test('每個模式按 Ctrl+F 都能在頁面裡尋找：筆數、上一筆／下一筆、標示', async () => {
  const { page } = s
  const modes = await (async () => {
    await createNote(page, '先開一頁')
    return page.locator('[data-region="mode-switch"] [role="radio"]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.testid!.replace(/^mode-/, '')))
  })()
  expect(modes.length).toBeGreaterThanOrEqual(4)

  for (const mode of modes) {
    const where = `${mode} 模式`
    // 開頭、表格裡（混合模式渲染成表格）、很後面（編輯器還沒畫出來的地方）各一筆，大小寫都不一樣
    await createNote(page, `尋找-${mode}`, '開頭 apple 的 **粗體**\n\n| 水果 | 數量 |\n| --- | --- |\n| Apple | 3 |\n\n')
    await page.keyboard.insertText(`${Array.from({ length: 300 }, (_, i) => `第 ${i} 行`).join('\n\n')}\n\n最後 APPLE 結束`)
    await page.keyboard.press('ControlOrMeta+Home')
    await page.getByTestId(`mode-${mode}`).click()
    const hasEditor = (await page.locator('[data-editor-display]').count()) > 0

    await page.keyboard.press('ControlOrMeta+f')
    const input = page.getByTestId('page-find-input')
    await expect(input, `${where}：打開尋找列`).toBeFocused()
    await input.fill('apple')
    await expect(count(page), `${where}：筆數`).toHaveText('1 / 3')
    await expect.poll(async () => (await highlights(page)).current, `${where}：標出目前這一筆`).toBe('apple')
    expect((await highlights(page)).all, `${where}：標出符合的字`).toBeGreaterThan(0)

    await input.press('Enter')
    await expect(count(page), `${where}：下一筆`).toHaveText('2 / 3')
    await input.press('Enter')
    await expect(count(page), `${where}：下一筆`).toHaveText('3 / 3')
    // 最後一筆在很下面：捲過去，看得到、標成目前這一筆
    await expect.poll(async () => (await highlights(page)).current, `${where}：捲到最後一筆`).toBe('APPLE')
    await expect(page.getByText('最後 APPLE 結束').first(), `${where}：捲到最後一筆`).toBeInViewport()
    await input.press('Enter')
    await expect(count(page), `${where}：最後一筆的下一筆回到第一筆`).toHaveText('1 / 3')
    await input.press('Shift+Enter')
    await expect(count(page), `${where}：上一筆`).toHaveText('3 / 3')
    await page.getByTestId('page-find-prev').click()
    await expect(count(page), `${where}：上一筆的按鈕`).toHaveText('2 / 3')

    // 中文、找不到
    await input.fill('第 299 行')
    await expect(count(page), `${where}：中文`).toHaveText('1 / 1')
    await input.fill('沒有這個字')
    await expect(count(page), `${where}：找不到`).toHaveText('找不到')

    // Esc 關掉：標示清掉；有編輯器的話焦點回到編輯器，選著剛剛找到的那一筆
    await input.fill('APPLE 結束')
    await expect(count(page)).toHaveText('1 / 1')
    await input.press('Escape')
    await expect(page.getByTestId('page-find'), `${where}：Esc 關掉`).toHaveCount(0)
    expect(await highlights(page), `${where}：關掉後不再標示`).toEqual({ all: 0, current: '' })
    if (hasEditor) {
      await expect(page.locator('[data-editor-display] .cm-content').first(), `${where}：焦點回到編輯器`).toBeFocused()
      await page.keyboard.type('找到了')
      await expect(page.locator('[data-editor-display] .cm-content').first(), `${where}：游標在找到的那一筆`).toContainText('最後 找到了')
    }
  }
})

test('選了字再按 Ctrl+F 直接找那些字；指令面板也打得開', async () => {
  const { page } = s
  await createNote(page, '選取', '第一個 banana\n\n第二個 banana')
  await editor(page).locator('.cm-line').first().dblclick({ position: { x: 5, y: 5 } })
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('Shift+End')
  await page.keyboard.press('ControlOrMeta+f')
  await expect(page.getByTestId('page-find-input')).toHaveValue('第一個 banana')
  await expect(count(page)).toHaveText('1 / 1')
  await page.getByTestId('page-find-close').click()
  await expect(page.getByTestId('page-find')).toHaveCount(0)

  // 指令面板
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('find in page')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('page-find-input')).toBeFocused()
  await page.getByTestId('page-find-input').fill('banana')
  await expect(count(page)).toHaveText('1 / 2')
})
