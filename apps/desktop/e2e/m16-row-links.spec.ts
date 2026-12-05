import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

// 連到資料列 [[資料庫/列]]、資料庫和資料列頁面的反向連結、改名時自動更新連結。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function createDatabase(page: Page, title: string, rows: string[]) {
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill(title)
  for (const r of rows) {
    await page.getByTestId('new-row').click()
    await page.getByTestId('row-page').getByTestId('row-title').fill(r)
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('row-page')).toBeHidden()
  }
  await expect(treeItem(page, title)).toBeVisible()
}

const rowPage = (page: Page) => page.getByTestId('row-page')
const completion = (page: Page) => page.locator('.cm-tooltip-autocomplete li')

/** 切到原始碼模式（每篇記住自己的模式），看得到完整的 Markdown。 */
async function rawBody(page: Page) {
  await page.getByTestId('mode-source').click()
  return editor(page)
}

test('連到資料列：先選資料庫再選列；點了打開那一列；資料庫和資料列頁面都有反向連結', async () => {
  const { page } = s
  await createDatabase(page, '任務', ['寫報告', '開會'])

  // 用自動完成：[[任 → 選「任務/」→ 列出資料列 → 選「開會」
  await createNote(page, '週會')
  await editor(page).click()
  await page.keyboard.type('今天要 [[任')
  await expect(completion(page).filter({ hasText: /^任務\/?/ })).toHaveCount(2)
  await completion(page).filter({ hasText: '任務/' }).click()
  // 換成資料列清單（順序跟著系統語系的 localeCompare，不比順序）
  await expect(completion(page)).toHaveCount(2)
  await expect(completion(page).filter({ hasText: '寫報告' })).toHaveCount(1)
  await completion(page).filter({ hasText: '開會' }).click()
  await expect(editor(page)).toContainText('[[任務/開會]]')
  await page.keyboard.type('，另外看 [[任務]]')
  await settle(page)

  // 點連結：打開那一列（整頁，不是蓋在資料庫上的彈窗）
  await page.getByTestId('note-title').click() // 讓連結渲染成可以點的樣子
  await page.locator('.cm-sd-wikilink', { hasText: '任務/開會' }).click()
  await expect(rowPage(page)).toHaveAttribute('data-layout', 'page')
  await expect(page.getByTestId('database-page')).toBeHidden()
  await expect(rowPage(page).getByTestId('row-title')).toHaveValue('開會')

  // 資料列頁面的反向連結
  const rowLinks = rowPage(page).getByTestId('backlink-item')
  await expect(rowLinks).toHaveCount(1)
  await expect(rowLinks.first()).toContainText('週會')
  await expect(rowLinks.first()).toContainText('[[任務/開會]]')
  // 回到資料庫
  await rowPage(page).getByTestId('row-back').click()
  await expect(rowPage(page)).toBeHidden()

  // 資料庫頁面的反向連結（[[任務]]）
  const dbLinks = page.getByTestId('database-page').getByTestId('backlink-item')
  await expect(dbLinks).toHaveCount(1)
  await expect(dbLinks.first()).toContainText('[[任務]]')

  // 點反向連結回到筆記
  await dbLinks.first().click()
  await expect(page.getByTestId('note-title')).toHaveValue('週會')

  // 連到不存在的列：在那個資料庫新增一列並打開
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n[[任務/新的工作]]')
  await page.getByTestId('note-title').click()
  await page.locator('.cm-sd-wikilink', { hasText: '任務/新的工作' }).click()
  await expect(rowPage(page).getByTestId('row-title')).toHaveValue('新的工作')
})

test('改名時自動更新連結：資料列、筆記、資料庫（連帶 [[資料庫/列]]）', async () => {
  const { page } = s
  await createDatabase(page, '任務', ['寫報告'])
  await createNote(page, '目標筆記', '內容')
  await createNote(page, '來源', '看 [[任務/寫報告|報告]]、[[目標筆記#t=1]] 和 [[任務]]')
  await settle(page)

  // 資料列改名（從連結打開那一列）
  await page.getByTestId('note-title').click()
  await page.locator('.cm-sd-wikilink', { hasText: '報告' }).click()
  const title = rowPage(page).getByTestId('row-title')
  await title.fill('寫週報')
  await title.blur()
  await page.keyboard.press('Escape')
  await treeItem(page, '來源').click()
  await expect(await rawBody(page)).toContainText('[[任務/寫週報|報告]]', { timeout: 10_000 })

  // 筆記改名（側欄）
  await treeItem(page, '目標筆記').click()
  await page.getByTestId('note-title').fill('新目標')
  await page.getByTestId('note-title').press('Enter') // 焦點移到正文 = 改完了
  await treeItem(page, '來源').click()
  await expect(await rawBody(page)).toContainText('[[新目標#t=1]]', { timeout: 10_000 })

  // 資料庫改名：[[任務]] 和 [[任務/寫週報]] 都跟著改
  await treeItem(page, '任務').click()
  await page.getByTestId('note-title').fill('工作')
  await page.getByTestId('note-title').blur()
  await treeItem(page, '來源').click()
  await expect(await rawBody(page)).toContainText('[[工作/寫週報|報告]]', { timeout: 10_000 })
  await expect(editor(page)).toContainText('[[工作]]')
  await expect(page.getByText(/已更新 \d+ 篇的連結/).first()).toBeVisible()
})

test('原始碼模式和分割模式也有 [[ 自動完成（筆記、資料庫、資料列）', async () => {
  const { page } = s
  await createDatabase(page, '任務', ['寫報告'])
  await createNote(page, '週會')

  await editor(page).click()
  await page.getByTestId('mode-source').click()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('[[任')
  await expect(completion(page).filter({ hasText: /^任務\/?/ })).toHaveCount(2)
  await completion(page).filter({ hasText: '任務/' }).click()
  await expect(completion(page).filter({ hasText: '寫報告' })).toHaveCount(1)
  await completion(page).filter({ hasText: '寫報告' }).click()
  await expect(editor(page)).toContainText('[[任務/寫報告]]')

  await page.getByTestId('mode-split').click()
  await expect(page.getByTestId('split-view')).toBeVisible()
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n[[週')
  await expect(completion(page).filter({ hasText: '週會' })).toHaveCount(1)
})
