import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, treeItem } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const palette = (page: Page) => page.getByTestId('command-palette')
const command = (page: Page, key: string) => palette(page).locator(`[data-command="${key}"]`)

/** Ctrl+K 打開指令面板，打字，等那個指令出現後按 Enter（選第一個符合的）。 */
async function run(page: Page, query: string, key: string) {
  await page.keyboard.press('ControlOrMeta+k')
  await expect(palette(page)).toBeVisible()
  await page.getByTestId('palette-input').fill(query)
  await expect(command(page, key)).toBeVisible()
  await expect(command(page, key)).toHaveAttribute('data-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(palette(page)).toBeHidden()
  // 插入、格式：面板關掉後焦點才回到編輯器（onCloseAutoFocus），等它回來再打字，
  // 不然慢一點的機器（CI 的 macOS、Windows）第一個字會打到別的地方
  if (/^(insert|format):/.test(key)) await expect(page.locator('[data-testid="markdown-editor"]:focus-within')).toHaveCount(1)
}

test('新的工作區自動放一篇「開始使用」並打開；刪掉後從指令面板再叫出來', async () => {
  const { page } = s
  await expect(treeItem(page, '開始使用')).toBeVisible()
  await expect(page.getByTestId('note-title')).toHaveValue('開始使用')
  await expect(editor(page)).toContainText('指令面板')

  // 移到垃圾桶（指令面板），再用「開始使用」叫出來
  await run(page, '垃圾桶', 'trashPage')
  await expect(treeItem(page, '開始使用')).toHaveCount(0)
  await run(page, '開始使用', 'welcome')
  await expect(treeItem(page, '開始使用')).toBeVisible()
  await expect(page.getByTestId('note-title')).toHaveValue('開始使用')
  await expect(editor(page)).toContainText('指令面板')

  // 從指令面板建立工作區：新的工作區也有一篇
  await run(page, '建立工作區', 'newWorkspace')
  await page.getByRole('dialog').getByRole('textbox').fill('第二個工作區')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('workspace-name')).toHaveText('第二個工作區')
  await expect(treeItem(page, '開始使用')).toBeVisible()
  await expect(page.getByTestId('note-title')).toHaveValue('開始使用')
})

test('指令面板：插入、格式、留言對編輯器做；切換模式、新增頁面、前往頁面', async () => {
  const { page } = s
  await createNote(page, '筆記', '第一段')
  const ed = editor(page)

  // 插入：中文名稱、英文關鍵字都找得到；插入後焦點回到編輯器，游標在第一格
  await run(page, '表格', 'insert:table')
  await page.keyboard.type('欄')
  await expect(ed).toContainText('| 欄 |  |')
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n\n')
  await run(page, '標題 3', 'insert:h3')
  await page.keyboard.type('小標')
  await expect(ed).toContainText('### 小標')

  // 格式：選取的文字變粗體
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.press('Shift+ArrowLeft')
  await run(page, '粗體', 'format:bold')
  await expect(ed).toContainText('### **小標**')

  // 留言：有選取時才有這一項，選了打開留言的草稿
  await page.keyboard.press('End')
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.press('Shift+ArrowLeft')
  await page.keyboard.press('Shift+ArrowLeft')
  await run(page, '對選取', 'edit:comment')
  await expect(page.getByTestId('comment-new-input')).toBeFocused()
  await page.keyboard.type('面板留的言')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(ed.locator('.cm-sd-comment')).toHaveCount(1)
  await page.getByTestId('comments-close').click()

  // 沒有選取：沒有「對選取的文字留言」
  await ed.locator('.cm-line').first().click()
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('留言')
  await expect(command(page, 'comments')).toBeVisible()
  await expect(command(page, 'edit:comment')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(palette(page)).toBeHidden()

  // 切換模式：目前的模式不列
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('模式')
  await expect(command(page, 'modeSplit')).toBeVisible()
  await expect(command(page, 'modeHybrid')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(palette(page)).toBeHidden()
  await run(page, 'split', 'modeSplit') // 英文關鍵字也找得到
  await expect(page.getByTestId('mode-split')).toHaveAttribute('aria-checked', 'true')
  await run(page, '預覽模式', 'modePreview')
  await expect(page.getByTestId('mode-preview')).toHaveAttribute('aria-checked', 'true')
  // 預覽模式沒有編輯器：沒有插入
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('表格')
  await expect(command(page, 'insert:table')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(palette(page)).toBeHidden()
  await run(page, '混合', 'modeHybrid')
  await expect(page.getByTestId('mode-hybrid')).toHaveAttribute('aria-checked', 'true')

  // 我的任務
  await run(page, '我的任務', 'myTasks')
  await expect(page.getByTestId('my-tasks-page')).toBeVisible()

  // 新增資料庫
  await run(page, '新增資料庫', 'newDatabase')
  await expect(page.getByTestId('database-page')).toBeVisible()

  // 打的字不是指令：前往頁面（帶著打的字到快速切換）
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('筆記')
  await page.getByTestId('palette-find-page').click()
  await expect(page.getByTestId('switcher-input')).toHaveValue('筆記')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('note-title')).toHaveValue('筆記')

  // 側欄的按鈕也打得開；再按一次 Ctrl+K 關掉
  await page.getByTestId('open-palette').click()
  await expect(palette(page)).toBeVisible()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(palette(page)).toBeHidden()
})

test('Ctrl+,（macOS：⌘,）打開設定，再按一次關掉；在編輯器裡也有效', async () => {
  const { page } = s
  await createNote(page, '筆記', '內容')
  const nav = page.getByTestId('settings-nav')
  // 焦點在編輯器裡
  await page.keyboard.press('ControlOrMeta+,')
  await expect(nav).toBeVisible()
  await page.keyboard.press('ControlOrMeta+,')
  await expect(nav).toBeHidden()
  await expect(editor(page)).toContainText('內容')
  await expect(editor(page)).not.toContainText(',')
  // 指令面板上顯示這組快捷鍵
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('設定')
  await expect(command(page, 'settings')).toContainText(',')
})

test('快捷鍵總覽：不在打字的時候按 ?；在編輯器裡 ? 是打字', async () => {
  const { page } = s
  await createNote(page, '筆記', '內容')
  const ed = editor(page)

  // 在編輯器裡打 ?：是文字
  await page.keyboard.type('?')
  await expect(ed).toContainText('內容?')
  await expect(page.getByTestId('shortcuts-dialog')).toHaveCount(0)

  // 焦點離開輸入的地方（點檔案樹）再按 ?
  await treeItem(page, '筆記').click()
  await page.keyboard.press('?')
  const dlg = page.getByTestId('shortcuts-dialog')
  await expect(dlg).toBeVisible()
  const mod = process.platform === 'darwin' ? '⌘' : 'Ctrl'
  await expect(dlg.locator('[data-shortcut="palette"]')).toContainText(mod)
  await expect(dlg.locator('[data-shortcut="palette"] kbd').last()).toHaveText('K')
  await expect(dlg.locator('[data-shortcut="bold"] kbd').last()).toHaveText('B')
  await expect(dlg.locator('[data-shortcut="slash"]')).toContainText('/')
  await expect(dlg.getByTestId('shortcuts-group')).toHaveCount(6)
  await page.keyboard.press('Escape')
  await expect(dlg).toBeHidden()

  // 指令面板、側欄的按鈕也打得開
  await run(page, '快捷鍵', 'shortcuts')
  await expect(dlg).toBeVisible()
  // 總覽裡的連結打開指令面板
  await dlg.getByTestId('shortcuts-open-palette').click()
  await expect(palette(page)).toBeVisible()
  await expect(dlg).toBeHidden()
  await page.keyboard.press('Escape')
  await page.getByTestId('open-shortcuts').click()
  await expect(dlg).toBeVisible()
})
