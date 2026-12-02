import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle } from './helpers'

// 留言：選取文字後留言、回覆、改、刪、解決、重新打開；範圍跟著正文移動；原文刪掉後討論串還在；
// 編輯器標底色、預覽標區塊；點底色打開那個討論串；資料列的正文也能留言。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

/** 選取編輯器裡的某段文字（用鍵盤：先找到那一行）。 */
async function selectText(page: Page, text: string) {
  const line = editor(page).locator('.cm-line', { hasText: text }).first()
  await line.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+Home')
}

const threads = (page: Page) => page.getByTestId('comments-panel').getByTestId('comment-thread')

test('留言：新增、回覆、改、刪、解決、重新打開、刪除整串', async () => {
  const { page } = s
  await createNote(page, '提案')
  await editor(page).click()
  await page.keyboard.insertText('預算是三百萬。\n\n時程是三個月。')

  // 工具列的「留言」
  await selectText(page, '預算是三百萬。')
  await page.getByTestId('toolbar-comment').click()
  await expect(page.getByTestId('comment-new-input')).toBeFocused()
  await page.keyboard.type('預算的來源是？')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(threads(page)).toHaveCount(1)
  await expect(threads(page).first().getByTestId('comment-quote')).toHaveText('預算是三百萬。')
  await expect(page.getByTestId('comments-count')).toHaveText('1')
  await expect(editor(page).locator('.cm-sd-comment')).toHaveText('預算是三百萬。')

  // Ctrl+Alt+M
  await selectText(page, '時程是三個月。')
  await page.keyboard.press('ControlOrMeta+Alt+m')
  await expect(page.getByTestId('comment-new-input')).toBeFocused()
  await page.keyboard.type('會不會太趕')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(threads(page)).toHaveCount(2)
  await expect(page.getByTestId('comments-count')).toHaveText('2')

  // 回覆、改、刪
  const first = threads(page).first()
  await first.getByTestId('comment-reply-input').fill('來自去年的結餘')
  await first.getByTestId('comment-reply-send').click()
  await expect(first.getByTestId('comment-text')).toHaveText(['預算的來源是？', '來自去年的結餘'])
  const reply = first.getByTestId('comment-message').nth(1)
  await reply.hover()
  await reply.getByTestId('comment-edit').click()
  await reply.getByTestId('comment-editor-input').fill('來自去年的結餘和補助')
  await reply.getByTestId('comment-editor-send').click()
  await expect(first.getByTestId('comment-text').nth(1)).toHaveText('來自去年的結餘和補助')
  await expect(reply).toContainText('已編輯')
  await reply.hover()
  await reply.getByTestId('comment-delete').click()
  await expect(first.getByTestId('comment-message')).toHaveCount(1)

  // 解決：底色拿掉，收到「已解決」裡；重新打開
  await first.getByTestId('comment-resolve').click()
  await expect(threads(page)).toHaveCount(1)
  await expect(editor(page).locator('.cm-sd-comment')).toHaveText('時程是三個月。')
  await expect(page.getByTestId('comments-count')).toHaveText('1')
  await page.getByTestId('comments-show-resolved').click()
  const resolved = page.locator('[data-testid="comment-thread"][data-resolved="true"]')
  await expect(resolved.getByTestId('comment-resolved-by')).toContainText('標成已解決')
  await resolved.getByTestId('comment-reopen').click()
  await expect(page.locator('[data-testid="comment-thread"][data-resolved="true"]')).toHaveCount(0)
  await expect(editor(page).locator('.cm-sd-comment')).toHaveCount(2)

  // 刪除整串
  await threads(page).last().getByTestId('comment-delete-thread').click()
  await expect(threads(page)).toHaveCount(1)
})

test('留言的範圍跟著正文移動；點底色打開那個討論串；原文刪掉後討論串還在；預覽標出區塊', async () => {
  const { page } = s
  await createNote(page, '筆記')
  await editor(page).click()
  await page.keyboard.insertText('重點在這裡。\n\n另一段。')
  await selectText(page, '重點在這裡。')
  await page.getByTestId('toolbar-comment').click()
  await page.keyboard.type('看一下')
  await page.keyboard.press('ControlOrMeta+Enter')

  // 前面加字：底色還是同一段
  await editor(page).locator('.cm-line').first().click()
  await page.keyboard.press('Home')
  await page.keyboard.type('【新】')
  await expect(editor(page).locator('.cm-sd-comment')).toHaveText('重點在這裡。')

  // 點底色：打開那個討論串
  await page.getByTestId('comments-close').click()
  await page.getByTestId('note-title').click()
  await editor(page).locator('.cm-sd-comment').click()
  await expect(page.getByTestId('comments-panel')).toBeVisible()
  await expect(threads(page).first()).toHaveAttribute('data-focused', 'true')

  // 預覽：有留言的區塊
  await page.getByTestId('mode-preview').click()
  await expect(page.getByTestId('markdown-preview').locator('.sd-commented')).toHaveText('【新】重點在這裡。')
  await page.getByTestId('mode-hybrid').click()

  // 原文整段刪掉：討論串還在，顯示「原文已刪除」
  await selectText(page, '重點在這裡。')
  await page.keyboard.press('Delete')
  await expect(threads(page).first().getByTestId('comment-orphaned')).toBeVisible()
  await expect(editor(page).locator('.cm-sd-comment')).toHaveCount(0)
})

test('資料列的正文也能留言（面板在正文下面）', async () => {
  const { page } = s
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('任務')
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill('寫報告')
  const ed = row.locator('[data-editor-display] .cm-content')
  await ed.click()
  await page.keyboard.insertText('報告要包含數字')
  await page.keyboard.press('Shift+Home')
  await page.getByTestId('toolbar-comment').click()
  await expect(row.getByTestId('comment-new-input')).toBeFocused()
  await page.keyboard.type('哪些數字？')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(row.getByTestId('comment-thread')).toHaveCount(1)
  await expect(ed.locator('.cm-sd-comment')).toHaveText('報告要包含數字')
  await expect(row.getByTestId('comments-count')).toHaveText('1')
  await settle(page)
})
