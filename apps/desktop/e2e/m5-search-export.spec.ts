import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

async function newDatabaseWithRow(page: Page, db: string, row: string, body: string) {
  await page.getByTestId('new-database').click()
  await page.getByTestId('note-title').fill(db)
  await page.getByTestId('new-row').click()
  const rp = page.getByTestId('row-page')
  await rp.getByTestId('row-title').fill(row)
  await rp.locator('.cm-content').click()
  await page.keyboard.type(body)
  await page.keyboard.press('Escape')
  await expect(rp).toBeHidden()
}

test('全文搜尋：筆記、資料列正文，點結果直接打開資料列', async () => {
  const { app, page, userData } = await launch()
  try {
    await createNote(page, '週會', '這週討論了向量資料庫的選型')
    await createNote(page, 'English note', 'The quick brown fox')
    await newDatabaseWithRow(page, '任務', '調查方案', '比較三種向量資料庫')
    await page.keyboard.press('Control+Shift+F')
    await page.getByTestId('search-input').fill('向量')
    const hits = page.getByTestId('search-hit')
    await expect(hits).toHaveCount(2)
    await expect(page.getByTestId('search-dialog').locator('mark').first()).toHaveText('向量')
    await page.getByTestId('search-input').fill('QUICK fox')
    await expect(hits).toHaveCount(1)
    await expect(hits.first()).toContainText('English note')
    // 一整句話：不用每個字都出現，符合最多的排最前面
    await page.getByTestId('search-input').fill('向量資料庫要怎麼選型')
    await expect(hits).toHaveCount(2)
    await expect(hits.first()).toContainText('週會')
    await expect(hits.first().locator('mark').first()).toHaveText('向量資料庫')

    await page.getByTestId('search-input').fill('三種')
    await expect(hits).toHaveCount(1)
    await expect(hits.first()).toContainText('調查方案') // 等結果更新，避免點到上一個查詢的結果
    await expect(hits.first().getByTestId('search-hit-kind')).toHaveText('資料列 · 任務')
    await hits.first().click()
    await expect(page.getByTestId('row-page').getByTestId('row-title')).toHaveValue('調查方案')

    // 丟進垃圾桶的不會出現
    // 先等搜尋對話框關閉的動畫跑完：還在關的時候按 Escape，會被它接走，Row Page 不會關
    await expect(page.getByTestId('search-dialog')).toBeHidden()
    // 從搜尋結果打開的是整頁：回到資料庫
    await expect(page.getByTestId('row-page')).toHaveAttribute('data-layout', 'page')
    await page.getByTestId('row-back').click()
    await expect(page.getByTestId('row-page')).toBeHidden()
    await treeItem(page, '週會').click({ button: 'right' })
    await page.getByRole('menuitem', { name: '移到垃圾桶' }).click()
    await page.getByTestId('open-search').click()
    await page.getByTestId('search-input').fill('選型')
    await expect(page.getByTestId('search-dialog')).toContainText('找不到符合的內容')
  } finally {
    await app.close()
    cleanup(userData)
  }
})

test('匯出到資料夾，再匯入成新的工作區', async () => {
  const exportDir = mkdtempSync(join(tmpdir(), 'sd-export-'))
  const first = await launch(undefined, { SD_TEST_EXPORT_DIR: exportDir })
  const { page } = first
  await createNote(page, '首頁', '# 歡迎\n\n連到 [[規格]]')
  await createNote(page, '規格', '規格內容')
  await newDatabaseWithRow(page, '待辦', '買菜', '牛奶')
  await settle(page)
  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('export-workspace').click()
  await expect(page.getByText(/已匯出 \d+ 個檔案/)).toBeVisible()

  const root = join(exportDir, '我的工作區')
  const list = readdirSync(root).sort()
  expect(list).toEqual(expect.arrayContaining(['.share-doc', '待辦', '首頁.md', '規格.md']))
  expect(readFileSync(join(root, '首頁.md'), 'utf8')).toBe('# 歡迎\n\n連到 [[規格]]')
  expect(readFileSync(join(root, '待辦', '買菜.md'), 'utf8')).toBe('牛奶')
  await first.app.close()

  // 用另一個乾淨的資料目錄匯入
  const second = await launch(undefined, { SD_TEST_IMPORT_DIR: root })
  try {
    const p2 = second.page
    await p2.getByTestId('workspace-switcher').click()
    await p2.getByTestId('import-workspace').click()
    // 3 篇：首頁、規格，和新工作區自動放的「開始使用」
    await expect(p2.getByText('已匯入：3 篇筆記、1 個資料庫、1 筆資料')).toBeVisible()
    await expect(p2.getByTestId('workspace-name')).toHaveText('我的工作區')
    await treeItem(p2, '首頁').click()
    await expect(editor(p2)).toContainText('連到')
    await p2.locator('.cm-sd-wikilink', { hasText: '規格' }).click()
    await expect(p2.getByTestId('note-title')).toHaveValue('規格')
    await treeItem(p2, '待辦').click()
    await expect(p2.getByTestId('table-row')).toHaveCount(1)
  } finally {
    await second.app.close()
    cleanup(second.userData)
    cleanup(first.userData)
    cleanup(exportDir)
  }
})
