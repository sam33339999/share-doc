import { expect, test, type Locator, type Page } from '@playwright/test'

// 手機版面（窄螢幕、觸控）：只在 mobile-chrome（Pixel 7）和 mobile-safari（iPhone 14，WebKit）兩個 project 跑，見 playwright.config.ts。
// 側欄是抽屜、頁面頂端有一列按鈕、面板蓋滿畫面、鍵盤上方有一排編輯按鈕；其他功能跟桌面版面一樣。

const mainEditor = (page: Page) => page.locator('[data-region="main"] [data-testid="markdown-editor"] .cm-content')
const drawer = (page: Page) => page.locator('[data-region="sidebar"]')
const treeItem = (page: Page, title: string) =>
  page.locator('[data-testid="tree-item"]').filter({ has: page.locator('.sd-tree-title', { hasText: new RegExp(`^${title}$`) }) })
const completion = (page: Page) => page.locator('.cm-tooltip-autocomplete li')
const editBar = (page: Page) => page.getByTestId('mobile-edit-bar')

async function start(page: Page) {
  await page.goto('/')
  await expect(page.locator('[data-region="app"]')).toHaveAttribute('data-layout', 'mobile')
  // 新的工作區會打開「開始使用」
  await expect(page.getByTestId('note-title')).toHaveValue('開始使用')
}

async function openDrawer(page: Page) {
  await page.getByTestId('mobile-menu').tap()
  await expect(drawer(page)).toHaveAttribute('data-drawer', 'open')
}

/** 用頂端那一列的按鈕新增筆記，打標題和正文（正文用輸入法送字的方式，跟螢幕鍵盤一樣）。 */
async function createNote(page: Page, title: string, body = '') {
  await page.getByTestId('mobile-new-note').tap()
  const t = page.getByTestId('note-title')
  await expect(t).toHaveValue('')
  await t.fill(title)
  await t.press('Enter')
  await expect(mainEditor(page)).toBeFocused()
  if (body) await page.keyboard.insertText(body)
}

/** 把游標放到正文最後面（點最後一行）。 */
async function focusEnd(page: Page, ed: Locator) {
  await ed.locator('.cm-line').last().click()
  await ed.evaluate((el) => {
    // 游標移到文件最後：不靠鍵盤的 Ctrl+End（手機上沒有）
    const sel = getSelection()!
    sel.selectAllChildren(el)
    sel.collapseToEnd()
  })
  await expect(ed).toBeFocused()
}

/**
 * 正文裡含有這段字的那一行：是不是待辦事項、前面縮了幾格。
 * 混合模式把 `[ ]` 畫成核取方塊（文字裡看不到），原始碼模式是字面上的 `- [ ]`，兩種都算。
 */
const lineOf = (ed: Locator, text: string) =>
  ed.evaluate((el, t) => {
    const line = [...el.querySelectorAll<HTMLElement>('.cm-line')].findLast((l) => l.textContent!.includes(t))
    if (!line) return null
    const raw = line.textContent!
    return { task: /\[[ x]\]/.test(raw) || !!line.querySelector('input[type="checkbox"]'), indent: /^ */.exec(raw)![0].length }
  }, text)

/** 整頁不能左右捲（有東西比螢幕寬就會出現）。 */
const noOverflow = (page: Page) => expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

test('版面：側欄是抽屜，頂端有一列按鈕，整頁不會左右捲', async ({ page }) => {
  await start(page)
  await expect(page.getByTestId('mobile-bar')).toBeVisible()
  await expect(drawer(page)).toHaveAttribute('data-drawer', 'closed')
  await expect(drawer(page)).not.toBeVisible()
  await noOverflow(page)

  // 打開抽屜：檔案樹、新增、設定都在裡面
  await openDrawer(page)
  await expect(treeItem(page, '開始使用')).toBeVisible()
  await expect(drawer(page).getByTestId('open-settings')).toBeVisible()
  // 抽屜不佔滿：右邊留一條看得到頁面，點那裡關掉
  const box = (await drawer(page).boundingBox())!
  const width = page.viewportSize()!.width
  expect(box.width).toBeLessThan(width)
  await page.touchscreen.tap(width - 10, 300)
  await expect(drawer(page)).toHaveAttribute('data-drawer', 'closed')

  // 點了目前開著的那一頁也會關（頁面沒有變）
  await openDrawer(page)
  await treeItem(page, '開始使用').tap()
  await expect(drawer(page)).toHaveAttribute('data-drawer', 'closed')
  await noOverflow(page)
})

test('快速記一筆：新增筆記、打字，換頁後抽屜自己關，內容重新整理後還在', async ({ page }) => {
  await start(page)
  await createNote(page, '手機筆記', '在路上想到的事')
  await expect(mainEditor(page)).toContainText('在路上想到的事')
  await openDrawer(page)
  await expect(treeItem(page, '手機筆記')).toBeVisible()
  await treeItem(page, '開始使用').tap()
  await expect(drawer(page)).toHaveAttribute('data-drawer', 'closed')
  await expect(page.getByTestId('note-title')).toHaveValue('開始使用')
  // 上一頁
  await page.getByTestId('mobile-back').tap()
  await expect(page.getByTestId('note-title')).toHaveValue('手機筆記')
  await page.waitForTimeout(300)
  await page.reload()
  await expect(page.getByTestId('note-title')).toHaveValue('手機筆記')
  await expect(mainEditor(page)).toContainText('在路上想到的事')
})

/**
 * 每個編輯器都要有的編輯功能（手機版面）：鍵盤上方那排按鈕（/ 選單、[[、待辦、縮排、復原）和直接打字的 / 選單。
 * 跟桌面版 E2E m19 的 checkEditing 是同一個原則：功能不能只做在其中一個模式。
 */
async function checkEditing(page: Page, ed: Locator, where: string, mark: string) {
  await focusEnd(page, ed)
  await expect(editBar(page), `${where}：編輯按鈕列`).toBeVisible()

  // / 按鈕：打開選單，點一個項目
  await page.keyboard.insertText('\n\n')
  await page.getByTestId('edit-slash').tap()
  await expect(completion(page).first(), `${where}：/ 選單`).toBeVisible()
  await completion(page).filter({ hasText: '標題 2' }).tap()
  await page.keyboard.insertText('小節')
  await expect(ed, `${where}：/ 選單`).toContainText('## 小節')
  // 按了按鈕焦點還在編輯器（鍵盤不會收起來）
  await expect(ed, `${where}：焦點留在編輯器`).toBeFocused()

  // [[ 按鈕：列出頁面
  await page.keyboard.insertText('\n\n看 ')
  await page.getByTestId('edit-link').tap()
  await expect(completion(page).filter({ hasText: '目標' }), `${where}：[[ 自動完成`).toHaveCount(1)
  await completion(page).filter({ hasText: '目標' }).tap()
  await expect(ed, `${where}：[[ 自動完成`).toContainText('[[目標]]')

  // 待辦、縮排、減少縮排
  await page.keyboard.insertText('\n\n買牛奶')
  await page.getByTestId('edit-task').tap()
  await expect.poll(async () => (await lineOf(ed, '買牛奶'))?.task, { message: `${where}：待辦` }).toBe(true)
  // 混合模式會把清單符號畫成圖示，前面的空白數跟原始碼不一定一樣：比的是縮排前後差兩格
  const before = (await lineOf(ed, '買牛奶'))!.indent
  await page.getByTestId('edit-indent').tap()
  await expect.poll(async () => (await lineOf(ed, '買牛奶'))?.indent, { message: `${where}：縮排` }).toBe(before + 2)
  await page.getByTestId('edit-outdent').tap()
  await expect.poll(async () => (await lineOf(ed, '買牛奶'))?.indent, { message: `${where}：減少縮排` }).toBe(before)

  // 復原、重做
  await page.keyboard.insertText('\n\n要復原的字')
  await expect(ed).toContainText('要復原的字')
  // Y.UndoManager 把短時間內的修改併成一步：等一下再打，才是獨立的一步
  await page.waitForTimeout(600)
  // mark：每個模式打不一樣的字（同一篇筆記每個模式都跑一次，前一輪打的還在）
  await page.keyboard.insertText(mark)
  await expect(ed).toContainText(mark)
  await page.getByTestId('edit-undo').tap()
  await expect(ed, `${where}：復原`).not.toContainText(mark)
  await page.getByTestId('edit-redo').tap()
  await expect(ed, `${where}：重做`).toContainText(mark)

  // 粗體
  await page.keyboard.insertText('\n\n')
  await page.getByTestId('edit-bold').tap()
  await page.keyboard.insertText('重點')
  await expect(ed, `${where}：粗體`).toContainText('**重點**')

  // 收起鍵盤：焦點離開編輯器，按鈕列跟著消失
  await page.getByTestId('edit-hide-keyboard').tap()
  await expect(editBar(page), `${where}：收起鍵盤`).toHaveCount(0)
}

test('每個模式的編輯功能一樣（模式從畫面上的切換讀出來）；預覽裡的連結點得開', async ({ page }) => {
  test.setTimeout(120_000)
  await start(page)
  await createNote(page, '目標', '這是目標')
  await createNote(page, '首頁', '開頭 [[目標]]')

  const modes = await page.locator('[data-region="mode-switch"] [role="radio"]').evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.testid!.replace('mode-', '')))
  // 手機版面放不下左右兩欄：沒有分割模式
  expect(modes).toEqual(['source', 'hybrid', 'preview'])

  for (const mode of modes) {
    await page.getByTestId(`mode-${mode}`).tap()
    await expect(page.getByTestId(`mode-${mode}`)).toHaveAttribute('aria-checked', 'true')
    const editors = page.locator('[data-region="main"] [data-editor-display] .cm-content')
    const count = await editors.count()
    if (mode === 'preview') {
      expect(count).toBe(0)
      // 沒在編輯：沒有編輯按鈕列
      await expect(editBar(page)).toHaveCount(0)
      await page.locator('[data-region="main"] .sd-preview a', { hasText: '目標' }).first().tap()
      await expect(page.getByTestId('note-title')).toHaveValue('目標')
      await page.getByTestId('mobile-back').tap()
      await expect(page.getByTestId('note-title')).toHaveValue('首頁')
    } else {
      expect(count, `${mode} 模式要有編輯器`).toBe(1)
      await checkEditing(page, editors.first(), `${mode} 模式`, `〔${mode}〕`)
    }
    await noOverflow(page)
  }
})

test('在別的裝置選了分割模式的筆記：用混合模式開，回到寬螢幕還是分割', async ({ page }) => {
  await start(page)
  await createNote(page, '寬螢幕寫的', '內容')
  const id = await page.getByTestId('note-page').getAttribute('data-doc-id')
  await page.evaluate((key) => localStorage.setItem(key, 'split'), `sd:mode:${id}`)
  await page.reload()
  await expect(page.getByTestId('note-title')).toHaveValue('寬螢幕寫的')
  await expect(page.getByTestId('mode-hybrid')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('mode-split')).toHaveCount(0)
  await expect(page.getByTestId('split-view')).toHaveCount(0)

  // 視窗變寬（平板橫放、桌面）：換回桌面版面，側欄回到旁邊，這篇是分割模式
  await page.setViewportSize({ width: 1100, height: 800 })
  await expect(page.locator('[data-region="app"]')).toHaveAttribute('data-layout', 'desktop')
  await expect(page.getByTestId('mobile-bar')).toHaveCount(0)
  await expect(drawer(page)).toBeVisible()
  await expect(page.getByTestId('split-view')).toBeVisible()
})

test('我的任務：從頂端那一列打開，勾掉筆記裡的待辦', async ({ page }) => {
  await start(page)
  await createNote(page, '採買', '- [ ] 買牛奶\n- [ ] 買雞蛋\n')
  await page.getByTestId('mobile-tasks').tap()
  await expect(page.getByTestId('my-tasks-page')).toBeVisible()
  const item = page.getByTestId('my-checklist-item').filter({ hasText: '買牛奶' })
  await expect(item).toBeVisible()
  await item.getByTestId('my-checklist-done').tap()
  await expect(item).toHaveCount(0)
  await noOverflow(page)
  // 筆記裡那一行勾起來了
  await page.getByTestId('mobile-switcher').tap()
  await page.keyboard.insertText('採買')
  await page.getByTestId('switcher-item').filter({ hasText: '採買' }).first().tap()
  await expect(page.getByTestId('note-title')).toHaveValue('採買')
  await page.getByTestId('mode-source').tap()
  await expect(mainEditor(page)).toContainText('- [x] 買牛奶')
  await expect(mainEditor(page)).toContainText('- [ ] 買雞蛋')
})

test('資料庫：新增一筆直接整頁打開，正文一樣有編輯按鈕；工具列不會把畫面撐寬', async ({ page }) => {
  await start(page)
  await openDrawer(page)
  await drawer(page).getByTestId('new-database').tap()
  await expect(drawer(page)).toHaveAttribute('data-drawer', 'closed')
  await expect(page.getByTestId('database-page')).toBeVisible()
  await noOverflow(page)

  await page.getByTestId('new-row').tap()
  // 手機版面沒有彈窗：整頁
  const rowPage = page.getByTestId('row-page')
  await expect(rowPage).toHaveAttribute('data-layout', 'page')
  await rowPage.getByTestId('row-title').fill('第一筆')
  const body = rowPage.locator('[data-editor-display] .cm-content')
  await body.click()
  await expect(editBar(page)).toBeVisible()
  await page.getByTestId('edit-task').tap()
  await page.keyboard.insertText('確認規格')
  await expect.poll(async () => (await lineOf(body, '確認規格'))?.task).toBe(true)
  await page.getByTestId('edit-hide-keyboard').tap()
  await noOverflow(page)

  await page.getByTestId('row-back').tap()
  await expect(page.getByTestId('row-count')).toContainText('1')
  // 換成列表檢視（手機上比表格好讀）
  await page.getByTestId('add-view').tap()
  await page.getByTestId('add-list').tap()
  await expect(page.getByTestId('list-row').filter({ hasText: '第一筆' })).toBeVisible()
  await noOverflow(page)
})

test('AI 面板、留言、設定：蓋滿畫面，關得掉', async ({ page }) => {
  await start(page)
  const width = page.viewportSize()!.width

  await page.getByTestId('ai-button').tap()
  const ai = page.getByTestId('ai-panel')
  await expect(ai).toBeVisible()
  expect((await ai.boundingBox())!.width).toBe(width)
  await ai.getByTestId('ai-close').tap()
  await expect(ai).toHaveCount(0)

  await page.getByTestId('comments-button').tap()
  const comments = page.getByTestId('comments-panel')
  await expect(comments).toBeVisible()
  expect((await comments.boundingBox())!.width).toBe(width)
  await comments.getByTestId('comments-close').tap()
  await expect(comments).toHaveCount(0)

  await openDrawer(page)
  await drawer(page).getByTestId('open-settings').tap()
  const settings = page.getByTestId('settings-dialog')
  await expect(settings).toBeVisible()
  const box = (await settings.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(width)
  await noOverflow(page)
})
