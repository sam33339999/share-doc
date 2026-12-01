import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

test('版本歷史：手動存、比較差異、命名、還原（還原前的內容也存起來）；重新打開後第一次修改先自動存', async () => {
  const { page } = s
  const dialog = page.getByTestId('history-dialog')
  const items = dialog.getByTestId('history-item')

  await createNote(page, '歷史', '第一段')
  await settle(page)
  await page.getByTestId('history-button').click()
  await expect(dialog.getByTestId('history-empty')).toBeVisible()

  // 手動存一個版本
  await dialog.getByTestId('history-save').click()
  await expect(items).toHaveCount(1)
  await expect(items.first()).toHaveAttribute('data-kind', 'manual')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  // 改正文，再打開：最新的版本預設選起來，顯示跟目前的差異
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n第二段')
  await settle(page)
  await page.getByTestId('history-button').click()
  await expect(items.first()).toHaveAttribute('aria-current', 'true')
  await expect(dialog.getByTestId('history-stats')).toContainText('+1 −0')
  await expect(dialog.locator('[data-diff="add"]')).toHaveText(/第二段/)
  await dialog.getByTestId('history-view-content').click()
  await expect(dialog.getByTestId('history-content')).toContainText('第一段')
  await expect(dialog.getByTestId('history-content')).not.toContainText('第二段')

  // 命名
  await dialog.getByTestId('history-rename').click()
  await page.getByRole('dialog').last().getByRole('textbox').fill('初稿')
  await page.getByRole('dialog').last().getByRole('textbox').press('Enter')
  await expect(items.first().getByTestId('history-item-name')).toHaveText('初稿')

  // 還原：正文回到那個版本，還原前的內容存成「還原前」
  await dialog.getByTestId('history-restore').click()
  await expect(dialog).toBeHidden()
  await expect(editor(page)).toHaveText('第一段')
  await settle(page)
  await page.getByTestId('history-button').click()
  await expect(items).toHaveCount(2)
  await expect(items.first()).toHaveAttribute('data-kind', 'restore')
  await dialog.getByTestId('history-view-content').click()
  await expect(dialog.getByTestId('history-content')).toContainText('第二段')
  // 把還原取消掉（再還原回去）
  await dialog.getByTestId('history-restore').click()
  await expect(editor(page)).toContainText('第二段')
  await settle(page)

  // 第二次還原也先存了還原前的內容（「第一段」）
  await page.getByTestId('history-button').click()
  await expect(items).toHaveCount(3)
  await page.keyboard.press('Escape')

  // 重新打開 App：版本還在；第一次修改前先自動存下修改前的樣子
  await s.app.close()
  s = await launch(s.userData)
  const p2 = s.page
  await treeItem(p2, '歷史').click()
  await editor(p2).click()
  await p2.keyboard.press('ControlOrMeta+End')
  await p2.keyboard.type('\n第三段')
  await settle(p2)
  await p2.getByTestId('history-button').click()
  const items2 = p2.getByTestId('history-dialog').getByTestId('history-item')
  await expect(items2).toHaveCount(4)
  await expect(items2.first()).toHaveAttribute('data-kind', 'auto')
  await expect(items2.nth(3).getByTestId('history-item-name')).toHaveText('初稿')
  await expect(p2.locator('[data-diff="add"]')).toHaveText(/第三段/)
})
