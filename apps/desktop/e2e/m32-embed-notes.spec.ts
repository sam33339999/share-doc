import { expect, test, type Locator } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

// 嵌入筆記（`![[筆記]]`）：混合、分割、預覽模式都顯示那篇筆記的內容，跟著更新；裡面的連結點得開。
// 不會無限循環：自己嵌自己、互相嵌入時顯示說明。HTML 頁面清空後，自動高度的框縮回去。
// 資料庫嵌入成唯讀的檢視，資料列嵌入正文。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

/** 打開某篇筆記，把正文換成 `body`（用 insertText，不觸發自動完成）。 */
async function setBody(page: Launched['page'], title: string, body: string) {
  await treeItem(page, title).click()
  await expect(page.getByTestId('note-title')).toHaveValue(title)
  await editor(page).locator('.cm-line').first().click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(body)
  await page.getByTestId('note-title').click()
  await settle(page)
}

const embedOf = (scope: Locator, title: string) => scope.locator(`[data-testid="embed"][data-embed="${title}"]`)

test('嵌入筆記：每個模式都顯示內容，跟著更新，裡面的連結點得開', async () => {
  const { page } = s
  await createNote(page, '目標')
  await createNote(page, '數字')
  await createNote(page, '週報')
  await setBody(page, '數字', '**營收** 成長 12%\n\n詳見 [[目標]]')
  await setBody(page, '週報', '本週：\n\n![[數字]]\n\n結尾')

  const note = page.getByTestId('note-page')
  for (const mode of ['hybrid', 'split', 'preview']) {
    await page.getByTestId(`mode-${mode}`).click()
    const scope = mode === 'hybrid' ? note : page.getByTestId('markdown-preview')
    const embed = embedOf(scope, '數字')
    await expect(embed.getByTestId('embed-note').locator('strong'), `${mode}：嵌入的筆記`).toHaveText('營收')
    await expect(embed, `${mode}：標題列的圖示是筆記`).toHaveAttribute('data-kind', 'note')
  }

  // 改被嵌入的筆記，回來看到新的內容
  await setBody(page, '數字', '**營收** 成長 20%\n\n詳見 [[目標]]')
  await treeItem(page, '週報').click()
  const embed = embedOf(page.getByTestId('markdown-preview'), '數字')
  await expect(embed.getByTestId('embed-note')).toContainText('成長 20%')

  // 點嵌入的筆記裡的連結：打開那個連結（不是被嵌入的筆記）
  await embed.getByTestId('embed-note').locator('[data-wikilink="目標"]').click()
  await expect(page.getByTestId('note-title')).toHaveValue('目標')

  // 混合模式：點嵌入的筆記裡的連結也一樣
  await treeItem(page, '週報').click()
  await page.getByTestId('mode-hybrid').click()
  await embedOf(note, '數字').getByTestId('embed-note').locator('[data-wikilink="目標"]').click()
  await expect(page.getByTestId('note-title')).toHaveValue('目標')
})

test('嵌入不會無限循環：自己嵌自己、互相嵌入時顯示說明', async () => {
  const { page } = s
  await createNote(page, '甲')
  await createNote(page, '乙')
  await setBody(page, '乙', '乙的內容\n\n![[甲]]')
  await setBody(page, '甲', '甲的內容\n\n![[乙]]\n\n![[甲]]')
  await page.getByTestId('mode-preview').click()
  const preview = page.getByTestId('markdown-preview')

  // 甲 → 乙（顯示）→ 甲（循環，說明）
  const b = embedOf(preview, '乙').first()
  await expect(b.getByTestId('embed-note')).toContainText('乙的內容')
  await expect(embedOf(b, '甲').getByTestId('embed-notice')).toContainText('避免無限循環')
  // 甲 → 甲（自己嵌自己）
  const self = preview.locator(':scope > p > [data-testid="embed"][data-embed="甲"]')
  await expect(self.locator(':scope > .sd-embed-content > [data-testid="embed-notice"]')).toContainText('避免無限循環')
})

test('自動高度的嵌入：HTML 頁面清空後框縮回去，再寫內容又長回來', async () => {
  const { page } = s
  await page.getByTestId('new-html').click()
  await page.getByTestId('note-title').fill('長頁')
  await page.getByTestId('note-title').press('Enter')
  await page.keyboard.insertText('<div id="t" style="height: 500px">高的內容</div>')
  await settle(page)
  await createNote(page, '週報')
  await setBody(page, '週報', '開頭\n\n![[長頁]]\n\n結尾')
  await page.getByTestId('mode-preview').click()
  const embed = embedOf(page.getByTestId('markdown-preview'), '長頁')
  const height = () => embed.locator('.sd-embed-content').evaluate((el) => el.getBoundingClientRect().height)
  await expect.poll(height).toBeGreaterThanOrEqual(500)

  const clear = async (html: string) => {
    await treeItem(page, '長頁').click()
    await page.getByTestId('html-mode-source').click()
    await page.locator('[data-testid="html-source"] .cm-content').click()
    await page.keyboard.press('ControlOrMeta+a')
    if (html) await page.keyboard.insertText(html)
    else await page.keyboard.press('Delete')
    await settle(page)
    await treeItem(page, '週報').click()
  }
  await clear('')
  await expect(embed.getByTestId('embed-notice')).toContainText('這一頁還是空的')
  await expect.poll(height, { message: '清空後框縮回去' }).toBeLessThan(100)

  await clear('<div id="t" style="height: 300px">又有內容</div>')
  await expect(embed.frameLocator('[data-testid="html-sandbox"]').locator('#t')).toHaveText('又有內容')
  await expect.poll(height).toBeGreaterThanOrEqual(300)
})

test('嵌入資料庫和資料列：資料庫是唯讀的檢視，點「打開」到資料庫頁面打開那一列；資料列顯示正文，跟著更新', async () => {
  const { page } = s
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('任務')
  await page.getByTestId('note-title').press('Enter')
  for (const name of ['寫報告', '開會']) {
    await page.getByTestId('new-row').click()
    const row = page.getByTestId('row-page')
    await row.getByTestId('row-title').fill(name)
    if (name === '寫報告') {
      await row.locator('[data-editor-display] .cm-content').click()
      await page.keyboard.insertText('報告的**重點**')
    }
    await page.keyboard.press('Escape')
    await expect(row).toBeHidden()
  }
  await settle(page)
  await createNote(page, '週報')
  await setBody(page, '週報', '![[任務]]\n\n![[任務/寫報告]]')

  for (const mode of ['hybrid', 'preview']) {
    await page.getByTestId(`mode-${mode}`).click()
    const scope = mode === 'hybrid' ? page.getByTestId('note-page') : page.getByTestId('markdown-preview')
    const db = embedOf(scope, '任務')
    await expect(db, `${mode}：標題列的圖示是資料庫`).toHaveAttribute('data-kind', 'database')
    await expect(db.getByTestId('embed-database').getByTestId('open-row'), `${mode}：資料庫的列`).toHaveCount(2)
    await expect(db.getByTestId('embed-database'), `${mode}：唯讀`).toContainText('寫報告')
    await expect(db.getByTestId('new-row'), `${mode}：唯讀，不能新增`).toHaveCount(0)
    const row = embedOf(scope, '任務/寫報告')
    await expect(row, `${mode}：資料列`).toHaveAttribute('data-kind', 'row')
    await expect(row.getByTestId('embed-note').locator('strong'), `${mode}：資料列的正文`).toHaveText('重點')
  }

  // 點嵌入的資料庫裡的「打開」：到資料庫頁面打開那一列
  const db = embedOf(page.getByTestId('markdown-preview'), '任務')
  await db.getByTestId('open-row').first().click()
  await expect(page.getByTestId('row-page').getByTestId('row-title')).toHaveValue('寫報告')

  // 改資料列的正文，回來看到新的內容
  await page.getByTestId('row-page').locator('[data-editor-display] .cm-content').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.insertText(' 已更新')
  await page.keyboard.press('Escape')
  await settle(page)
  await treeItem(page, '週報').click()
  await expect(embedOf(page.getByTestId('markdown-preview'), '任務/寫報告').getByTestId('embed-note')).toContainText('已更新')
})
