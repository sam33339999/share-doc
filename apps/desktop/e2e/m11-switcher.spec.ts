import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, settle, treeItem } from './helpers'
import { ime } from './ime'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

test('快速切換：沒輸入時最近開過的在前面，Enter 回到上一篇', async () => {
  const { page } = s
  await createNote(page, '甲')
  await createNote(page, '乙')
  await createNote(page, '丙')
  await treeItem(page, '甲').click()
  await treeItem(page, '丙').click()

  // 關著的時候標題不在 DOM 裡
  await expect(page.getByRole('heading', { name: '快速切換' })).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+p')
  await expect(page.getByRole('dialog', { name: '快速切換' })).toBeVisible()
  const items = page.getByTestId('switcher-item')
  // 上一篇（甲）在最前面，目前這篇（丙）在最後
  await expect(items.first()).toContainText('甲')
  await expect(items.last()).toContainText('丙')
  await expect(items.first()).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('note-title')).toHaveValue('甲')

  // 再按一次就回到丙（來回切換）
  await page.keyboard.press('ControlOrMeta+p')
  await expect(items.first()).toContainText('丙')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('note-title')).toHaveValue('丙')
})

test('快速切換：標題比對、建立新筆記、轉到全文搜尋', async () => {
  const { page } = s
  await createNote(page, '專案規劃')
  await createNote(page, '規劃會議的專案')
  await createNote(page, '專案', '內文裡才有的關鍵字 xyzzy')
  await settle(page)

  await page.keyboard.press('ControlOrMeta+p')
  const input = page.getByTestId('switcher-input')
  await input.fill('專案')
  const items = page.getByTestId('switcher-item')
  // 完全相同 > 開頭相同 > 包含
  await expect(items).toHaveCount(3)
  await expect(items.nth(0)).toContainText(/^專案$/)
  await expect(items.nth(1)).toContainText('專案規劃')
  await expect(items.nth(0)).toHaveAttribute('aria-selected', 'true')

  // 沒有符合的標題：選中「建立」，Enter 建立新筆記
  await input.fill('全新的筆記')
  await expect(items).toHaveCount(0)
  await expect(page.getByTestId('switcher-create')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('note-title')).toHaveValue('全新的筆記')
  await expect(treeItem(page, '全新的筆記')).toBeVisible()

  // 轉到全文搜尋，關鍵字帶過去
  await page.keyboard.press('ControlOrMeta+p')
  await input.fill('xyzzy')
  await page.getByTestId('switcher-search').click()
  await expect(page.getByTestId('search-input')).toHaveValue('xyzzy')
  await expect(page.getByTestId('search-hit')).toHaveCount(1)
  await page.getByTestId('search-hit').click()
  await expect(page.getByTestId('note-title')).toHaveValue('專案')
})

test('快速切換：組字中按 Enter 只確認選字', async () => {
  const { page } = s
  await createNote(page, '筆記本')
  await createNote(page, '其他')
  await page.keyboard.press('ControlOrMeta+p')
  const input = page.getByTestId('switcher-input')
  await expect(input).toBeFocused()
  const i = await ime(page)
  await i.type(['ㄅ', 'ㄅㄧˇ'], '筆')
  await expect(input).toHaveValue('筆')
  await expect(page.getByRole('dialog', { name: '快速切換' })).toBeVisible()
  await expect(page.getByTestId('note-title')).toHaveValue('其他')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('note-title')).toHaveValue('筆記本')
})
