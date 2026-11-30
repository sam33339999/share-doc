import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const menu = (page: Page) => page.locator('.cm-tooltip-autocomplete')

/** 等選中的項目是 label，再按 Enter（CodeMirror 會忽略選單剛更新 75ms 內的 Enter，避免誤選）。 */
async function choose(page: Page, label: string) {
  await expect(menu(page).locator('[aria-selected="true"]')).toContainText(label)
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
}

/** 切到原始碼模式讀出原始 Markdown。 */
async function sourceText(page: Page) {
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toBeVisible()
  return editor(page).evaluate((el) => [...el.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\n'))
}

test('/ 選單：列出支援的語法，選了就插入範本', async () => {
  const { page } = s
  await createNote(page, 'slash')
  await editor(page).click()

  // 打 / 列出所有指令，有分組、右邊顯示語法
  await page.keyboard.type('/')
  await expect(menu(page)).toBeVisible()
  await expect(menu(page)).toContainText('標題 1')
  await expect(menu(page)).toContainText('版面')
  await expect(menu(page)).toContainText(':::row')

  // 英文關鍵字也找得到；Enter 插入
  await page.keyboard.type('todo')
  await choose(page, '待辦清單')
  await expect(menu(page)).toHaveCount(0)
  await page.keyboard.type('買菜')
  expect(await sourceText(page)).toBe('- [ ] 買菜')
})

test('/ 選單：原始碼模式也能用，中文也能搜尋；Esc 關掉後 / 留著', async () => {
  const { page } = s
  await createNote(page, 'slash2')
  await page.getByTestId('mode-source').click()
  await editor(page).click()

  await page.keyboard.type('/表')
  await choose(page, '表格')
  await page.keyboard.type('名稱')
  await page.keyboard.press('Tab')
  await page.keyboard.type('數量')
  expect(await sourceText(page)).toBe('| 名稱 | 數量 |\n| --- | --- |\n|  |  |')

  // sourceText 點了模式按鈕，焦點要放回編輯器
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/')
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)

  // 路徑、網址裡的 / 不會跳出選單
  await page.keyboard.type(' a/b')
  await expect(menu(page)).toHaveCount(0)
  expect((await sourceText(page)).split('\n').at(-1)).toBe('/ a/b')
})

test('/ 選單：分割模式插入版面容器，右邊預覽跟著更新', async () => {
  const { page } = s
  await createNote(page, 'slash3')
  await page.getByTestId('mode-split').click()
  const left = page.locator('[data-testid="split-editor"] .cm-content')
  await left.click()
  await page.keyboard.type('/center')
  await choose(page, '置中')
  await page.keyboard.type('置中的字')
  await expect(left).toContainText(':::center')
  await expect(page.getByTestId('split-preview')).toContainText('置中的字')
})
