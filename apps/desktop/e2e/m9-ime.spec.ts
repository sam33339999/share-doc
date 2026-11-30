import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, treeItem } from './helpers'
import { ime } from './ime'

/**
 * 輸入法組字（docs/manual-test-checklist.md 裡能自動化的部分）。
 * 選字框位置、畫面會不會跳動仍然要手動測。
 */

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const lines = (page: Page) =>
  editor(page).evaluate((el) => [...el.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\n'))

async function sourceText(page: Page) {
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toBeVisible()
  return lines(page)
}

test('正文：組字中按 Enter 只確認選字，不會換行', async () => {
  const { page } = s
  await createNote(page, '組字')
  await editor(page).click()
  const i = await ime(page)
  await i.type(['ㄐ', 'ㄐㄧㄣ', 'ㄐㄧㄣ'], '今')
  await i.type(['ㄊ', 'ㄊㄧㄢ'], '天')
  await expect(editor(page)).toHaveText('今天')
  // 組字結束後的 Enter 才換行
  await page.keyboard.press('Enter')
  await page.keyboard.type('x')
  expect(await sourceText(page)).toBe('今天\nx')
})

test('標題欄：組字中按 Enter 不會跳到正文', async () => {
  const { page } = s
  await page.getByTestId('new-note').click()
  const title = page.getByTestId('note-title')
  await title.click()
  const i = await ime(page)
  await i.type(['ㄅ', 'ㄅㄧˇ'], '筆')
  await expect(title).toBeFocused()
  await expect(title).toHaveValue('筆')
  await i.type(['ㄐ', 'ㄐㄧˋ'], '記')
  await expect(title).toHaveValue('筆記')
  await expect(title).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(editor(page)).toBeFocused()
  await expect(treeItem(page, '筆記')).toBeVisible()
})

test('檔案樹改名：組字中按 Enter 不會提早送出', async () => {
  const { page } = s
  await createNote(page, 'old')
  await treeItem(page, 'old').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '重新命名' }).click()
  const input = page.getByRole('textbox', { name: 'rename' })
  await input.fill('')
  const i = await ime(page)
  await i.type(['ㄒ', 'ㄒㄧㄣ'], '新')
  await expect(input).toBeVisible()
  await expect(input).toHaveValue('新')
  await i.type(['ㄇ', 'ㄇㄧㄥˊ'], '名')
  await expect(input).toHaveValue('新名')
  await page.keyboard.press('Enter')
  await expect(treeItem(page, '新名')).toBeVisible()
})

test('[[ 自動完成：組字確認後候選清單正確篩選', async () => {
  const { page } = s
  await createNote(page, '蘋果筆記')
  await createNote(page, '香蕉')
  await createNote(page, '來源')
  await editor(page).click()
  await page.keyboard.type('[[')
  const menu = page.locator('.cm-tooltip-autocomplete')
  await expect(menu).toContainText('香蕉')
  const i = await ime(page)
  await i.compose('ㄆ', 'ㄆㄧㄥˊ')
  await i.commit('蘋')
  await expect(menu).toContainText('蘋果筆記')
  await expect(menu).not.toContainText('香蕉')
})

test('/ 選單：組字中按 Enter 只確認選字，不會套用選單項目', async () => {
  const { page } = s
  await createNote(page, 'slash')
  await editor(page).click()
  await page.keyboard.type('/')
  const menu = page.locator('.cm-tooltip-autocomplete')
  await expect(menu).toBeVisible()
  const i = await ime(page)
  await i.type(['ㄅ', 'ㄅㄧㄠˇ'], '表')
  await i.type(['ㄍ', 'ㄍㄜˊ'], '格')
  await expect(editor(page)).toHaveText('/表格')
  await expect(menu.locator('[aria-selected="true"]')).toContainText('表格')
  // 組字結束後的 Enter 才套用
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
  expect(await sourceText(page)).toMatch(/^\| .* \|\n\| --- \| --- \|/)
})

test('live preview：在標題、粗體、連結那幾行組字，結果正確', async () => {
  const { page } = s
  await createNote(page, 'lp', '# 標題\n\n**粗體** 和 [連結](https://example.com)\n\n尾巴')
  const i = await ime(page)
  // 游標移到標題最後再組字（標記會因為游標進入而顯示，不能打斷組字）
  await page.locator('.cm-sd-h1').click()
  await page.keyboard.press('End')
  await i.type(['ㄧ', 'ㄧ'], '一')
  // 粗體那一行的最後
  await page.locator('.cm-line', { hasText: '粗體' }).click()
  await page.keyboard.press('End')
  await i.type(['ㄏ', 'ㄏㄠˇ'], '好')
  expect(await sourceText(page)).toBe('# 標題一\n\n**粗體** 和 [連結](https://example.com)好\n\n尾巴')
})

test('Database：儲存格和選項組字中按 Enter 只確認選字', async () => {
  const { page } = s
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('DB')

  // 新增一列，Row Page 的標題
  await page.getByTestId('new-row').click()
  const rowTitle = page.getByTestId('row-page').getByTestId('row-title')
  await rowTitle.click()
  const i = await ime(page)
  await i.type(['ㄉ', 'ㄉㄧˋ'], '第')
  await i.type(['ㄧ', 'ㄧ'], '一')
  await expect(rowTitle).toHaveValue('第一')
  await expect(page.getByTestId('row-page')).toBeVisible()
  await page.keyboard.press('Escape')

  // 表格的標題儲存格：組字中按 Enter 不會送出（還在編輯）
  const cell = page.getByTestId('title-input').first()
  await cell.click()
  await page.keyboard.press('End')
  await i.type(['ㄏ', 'ㄏㄤˊ'], '行')
  await expect(cell).toBeFocused()
  await expect(cell).toHaveValue('第一行')
  await page.keyboard.press('Enter')
  await expect(cell).not.toBeFocused()
  await expect(cell).toHaveValue('第一行')

  // select 欄位：組字建立新選項，Enter 只確認選字
  await page.getByTestId('add-prop').click()
  const dlg = page.getByTestId('property-dialog')
  await dlg.getByTestId('prop-name').fill('狀態')
  await dlg.getByTestId('prop-type').click()
  await page.getByRole('option', { name: '單選', exact: true }).click()
  await dlg.getByTestId('prop-save').click()
  await expect(dlg).toBeHidden()
  await page.getByTestId('table-row').first().getByRole('cell').nth(1).locator('button').click()
  const search = page.getByPlaceholder('搜尋或建立選項…')
  await expect(search).toBeFocused()
  await i.type(['ㄐ', 'ㄐㄧㄣˋ'], '進')
  await i.type(['ㄒ', 'ㄒㄧㄥˊ'], '行')
  await expect(search).toHaveValue('進行')
  await expect(page.getByRole('option', { name: /建立/ })).toBeVisible()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('table-row').first()).toContainText('進行')
})

test('復原：以整段組字為單位，不會一次只退一個注音符號', async () => {
  const { page } = s
  await createNote(page, 'undo', '開頭')
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.waitForTimeout(600) // 跟前面打的「開頭」分開成兩步
  const i = await ime(page)
  await i.compose('ㄅ', 'ㄅㄧ', 'ㄅㄧˇ')
  await i.commit('筆')
  await expect(editor(page)).toHaveText('開頭筆')
  await page.waitForTimeout(600) // 超過 CodeMirror 合併相鄰輸入的時間
  await page.keyboard.press('ControlOrMeta+z')
  await expect(editor(page)).toHaveText('開頭')
  await page.keyboard.press('ControlOrMeta+Shift+KeyZ')
  await expect(editor(page)).toHaveText('開頭筆')
})
