import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, settle } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const FLOW = (a: string, b: string) => `\`\`\`mermaid\nflowchart LR\n  ${a} --> ${b}\n\`\`\``

/** 直接設定編輯器內容（避免打字時被自動補上的清單或括號干擾）。 */
async function setBody(page: Page, text: string) {
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Delete')
  await page.evaluate((t) => navigator.clipboard?.writeText?.(t).catch(() => {}), text)
  await editor(page).evaluate((el, t) => {
    const dt = new DataTransfer()
    dt.setData('text/plain', t)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, text)
}

/** 讀出原始 Markdown：混合模式下容器是整塊 widget，所以暫時切到原始碼模式讀取。 */
async function docText(page: Page) {
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toBeVisible()
  const text = await editor(page).evaluate((el) => [...el.querySelectorAll('.cm-line')].map((l) => l.textContent).join('\n'))
  await page.getByTestId('mode-hybrid').click()
  await page.locator('.cm-content').click({ position: { x: 5, y: 5 } }).catch(() => {})
  await page.keyboard.press('ControlOrMeta+End')
  return text
}

test('三種模式：原始碼、混合、預覽；Ctrl+E 切換；重開後記住', async () => {
  const { page } = s
  await createNote(page, '模式測試')
  await setBody(page, `# 標題\n\n${FLOW('甲', '乙')}\n\n最後一行`)
  await page.keyboard.press('ControlOrMeta+End')

  // 混合（預設）：Mermaid 渲染成圖
  await expect(page.getByTestId('mode-hybrid')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('mermaid-preview').locator('svg')).toBeVisible()

  // 原始碼：看得到 ``` 和 #
  await page.getByTestId('mode-source').click()
  await expect(editor(page)).toContainText('```mermaid')
  await expect(editor(page)).toContainText('# 標題')
  await expect(page.getByTestId('mermaid-preview')).toHaveCount(0)

  // 預覽：唯讀 HTML
  await page.getByTestId('mode-preview').click()
  const preview = page.getByTestId('markdown-preview')
  await expect(preview.locator('h1')).toHaveText('標題')
  await expect(preview.getByTestId('preview-mermaid').locator('svg')).toBeVisible()
  await expect(page.locator('.cm-content')).toHaveCount(0)

  // Ctrl+E 回到上一次的編輯模式（原始碼），再按一次回到預覽
  await page.keyboard.press('Control+e')
  await expect(page.getByTestId('mode-source')).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Control+e')
  await expect(page.getByTestId('mode-preview')).toHaveAttribute('aria-checked', 'true')

  await settle(page)
  await s.app.close()
  s = await launch(s.userData)
  await expect(s.page.getByTestId('mode-preview')).toHaveAttribute('aria-checked', 'true')
  await expect(s.page.getByTestId('markdown-preview').locator('h1')).toHaveText('標題')
})

test('版面：右鍵置中、並排、調整欄寬；預覽模式顯示同樣的版面', async () => {
  const { page } = s
  await createNote(page, '版面測試')
  await setBody(page, `${FLOW('需求', '設計')}\n\n${FLOW('實作', '測試')}\n\n結尾`)
  await page.keyboard.press('ControlOrMeta+End')
  await expect(page.getByTestId('mermaid-preview')).toHaveCount(2)

  // 第一張圖置中
  await page.getByTestId('mermaid-preview').first().click({ button: 'right' })
  await page.getByTestId('layout-center').click()
  await page.keyboard.press('ControlOrMeta+End')
  expect(await docText(page)).toContain(':::center\n```mermaid')
  const centered = page.getByTestId('layout-block').first()
  await expect(centered.locator('.sd-align-center svg')).toBeVisible()
  const box = (await centered.boundingBox())!
  const svg = (await centered.locator('svg').boundingBox())!
  expect(Math.abs(svg.x + svg.width / 2 - (box.x + box.width / 2))).toBeLessThan(40)

  // 置中的區塊和下一張圖並排
  await centered.click({ button: 'right', position: { x: 5, y: 5 } })
  await page.getByTestId('layout-join').click()
  await page.keyboard.press('ControlOrMeta+End')
  expect(await docText(page)).toMatch(/^:::row\n:::center\n```mermaid[\s\S]*\n\|\|\|\n```mermaid[\s\S]*\n:::\n/)
  const row = page.getByTestId('layout-block').first()
  const cols = row.locator('.sd-row > .sd-col')
  await expect(cols).toHaveCount(2)
  const [c1, c2] = [(await cols.nth(0).boundingBox())!, (await cols.nth(1).boundingBox())!]
  expect(Math.abs(c1.y - c2.y)).toBeLessThan(2) // 同一列
  expect(c2.x).toBeGreaterThan(c1.x + c1.width - 1) // 左右排列
  expect(Math.abs(c1.width - c2.width)).toBeLessThan(4) // 預設等寬

  // 欄寬 1 : 2
  await row.click({ button: 'right', position: { x: 5, y: 5 } })
  await page.getByTestId('layout-ratios').click()
  await page.getByTestId('layout-ratio-1-2').click()
  await page.keyboard.press('ControlOrMeta+End')
  expect((await docText(page)).split('\n')[0]).toBe(':::row 1 2')
  await expect.poll(async () => {
    const a = (await row.locator('.sd-row > .sd-col').nth(0).boundingBox())!
    const b = (await row.locator('.sd-row > .sd-col').nth(1).boundingBox())!
    return Math.round((b.width / a.width) * 10) / 10
  }).toBeGreaterThan(1.8)

  // 預覽模式也是並排
  await page.getByTestId('mode-preview').click()
  const pcols = page.getByTestId('markdown-preview').locator('.sd-row > .sd-col')
  await expect(pcols).toHaveCount(2)
  await expect(pcols.nth(0).locator('.sd-align-center svg')).toBeVisible()
  await expect(pcols.nth(1).locator('svg')).toBeVisible()

  // 取消並排
  await page.getByTestId('mode-hybrid').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.getByTestId('layout-block').first().click({ button: 'right', position: { x: 5, y: 5 } })
  await page.getByTestId('layout-split').click()
  expect(await docText(page)).not.toContain(':::row')
})

test('選取後的擺放工具列：包成區塊，再和 Mermaid 並排（整組算一欄）', async () => {
  const { page } = s
  await createNote(page, '區塊測試')
  await setBody(page, `# 產品說明\n\n這是一段說明文字。\n\n${FLOW('輸入', '輸出')}`)

  // 選取標題和說明（前三行）
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+ArrowDown')
  await page.keyboard.press('Shift+End')
  const bar = page.getByTestId('layout-toolbar')
  await expect(bar).toContainText('已選 2 個區塊')
  await bar.getByTestId('toolbar-block').click()

  // 全選：區塊 + Mermaid = 2 個區塊，並排
  await page.keyboard.press('ControlOrMeta+a')
  await expect(bar).toContainText('已選 2 個區塊')
  await expect(bar.getByTestId('toolbar-row')).toHaveAttribute('title', '並排成 2 欄')
  await bar.getByTestId('toolbar-row').click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('ArrowDown')

  const text = await docText(page)
  expect(text).toBe(`:::row\n:::block\n# 產品說明\n\n這是一段說明文字。\n:::\n|||\n${FLOW('輸入', '輸出')}\n:::`)
  // 整篇只有這個容器，游標在哪都在容器裡；讓編輯器失去焦點，整篇就會渲染
  await page.getByTestId('note-title').click()
  const row = page.getByTestId('layout-block').first()
  const cols = row.locator('.sd-row > .sd-col')
  await expect(cols).toHaveCount(2)
  await expect(cols.nth(0).locator('.sd-block h1')).toHaveText('產品說明')
  await expect(cols.nth(0).locator('.sd-block')).toContainText('這是一段說明文字')
  await expect(cols.nth(1).locator('svg')).toBeVisible()
  const [a, b] = [(await cols.nth(0).boundingBox())!, (await cols.nth(1).boundingBox())!]
  expect(Math.abs(a.y - b.y)).toBeLessThan(2)
  expect(b.x).toBeGreaterThan(a.x + a.width - 1)
})

test('右鍵選單跟著選取範圍：選多個區塊時可以直接並排', async () => {
  const { page } = s
  await createNote(page, '右鍵並排')
  await setBody(page, '第一段\n\n第二段\n\n第三段')
  await page.keyboard.press('ControlOrMeta+a')
  await page.locator('.cm-line', { hasText: '第二段' }).click({ button: 'right' })
  const menu = page.getByTestId('layout-menu')
  await expect(menu).toContainText('已選 3 個區塊')
  await page.getByTestId('layout-row-selection').click()
  await page.keyboard.press('ControlOrMeta+End')
  expect(await docText(page)).toBe(':::row\n第一段\n|||\n第二段\n|||\n第三段\n:::')
})

test('程式碼上色：原始碼模式和預覽模式都有顏色', async () => {
  const { page } = s
  await createNote(page, '程式碼')
  await setBody(page, '```ts\nconst answer: number = 42\n```\n\n最後一行')
  await page.getByTestId('mode-source').click()
  await expect(editor(page).locator('.sd-tok', { hasText: 'const' })).toBeVisible()
  await page.getByTestId('mode-preview').click()
  const tok = page.getByTestId('markdown-preview').locator('pre .sd-tok', { hasText: 'const' })
  await expect(tok).toBeVisible()
  // 亮色主題用 --shiki-light 的顏色，不是預設的文字色
  const [color, light] = await tok.evaluate((el) => [getComputedStyle(el).color, el.style.getPropertyValue('--shiki-light')])
  expect(light).toMatch(/^#/)
  expect(color).not.toBe(await page.getByTestId('markdown-preview').evaluate((el) => getComputedStyle(el).color))
})

test('混合模式：表格渲染成表格、程式碼區塊藏起圍欄；點進去就回到原始碼', async () => {
  const { page } = s
  await createNote(page, '表格和程式碼')
  await setBody(page, '| 名稱 | 價格 |\n| --- | --- |\n| 蘋果 | 30 |\n| 香蕉 | 10 |\n\n```js\nlet a = 1\n```\n\n結尾')
  await page.getByTestId('note-title').click() // 游標離開編輯器：全部顯示渲染後的樣子

  const table = page.getByTestId('table-preview')
  await expect(table.locator('td', { hasText: '香蕉' })).toBeVisible()
  const lines = editor(page).locator('.cm-line')
  await expect(lines.filter({ hasText: 'let a = 1' })).toHaveCount(1)
  await expect(lines.filter({ hasText: /^```/ })).toHaveCount(0)

  // 點「香蕉」那一格：換回原始碼，游標在那一列，可以直接改
  await table.locator('td', { hasText: '香蕉' }).click()
  await expect(table).toBeHidden()
  await page.keyboard.press('End')
  await page.keyboard.type('5')
  await expect(editor(page)).toContainText('| 香蕉 | 10 |5')

  // 點進程式碼：圍欄出現
  await lines.filter({ hasText: 'let a = 1' }).click()
  await expect(lines.filter({ hasText: /^```js$/ })).toHaveCount(1)
})
