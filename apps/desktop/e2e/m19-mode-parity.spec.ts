import { expect, test, type Locator, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, treeItem } from './helpers'

// 每個模式的功能要一樣：模式清單從畫面上的模式切換讀出來（以後加新模式也會被測到），
// 每個模式裡的每個編輯器都跑同一組編輯操作，每個預覽都檢查連結點得開。
// 資料列的正文也是編輯器，一起測。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const completion = (page: Page) => page.locator('.cm-tooltip-autocomplete li')

/** 等選中的項目是 label，再按 Enter（CodeMirror 會忽略選單剛更新 75ms 內的 Enter）。 */
async function choose(page: Page, label: string) {
  await expect(page.locator('.cm-tooltip-autocomplete [aria-selected="true"]')).toContainText(label)
  await page.waitForTimeout(150)
  await page.keyboard.press('Enter')
}

/**
 * 拖曳、點擊前把目標捲到畫面中間：分割模式的預覽會跟著編輯器捲動，目標可能被頂端的標題列蓋住，
 * 滑鼠會按到標題（Playwright 的 boundingBox 不會自己捲動，click 也不會把被蓋住的目標捲出來）。
 */
const centerOf = (l: Locator) => l.evaluate((el) => el.scrollIntoView({ block: 'center' }))

/**
 * 等元素的位置穩定下來（連續兩次量到一樣）才拖曳：分割模式兩邊的捲動同步會晚一點回推，
 * 剛捲完量到的位置可能馬上又變了。
 */
async function stableBox(l: Locator) {
  let last = ''
  let box = await l.boundingBox()
  await expect
    .poll(async () => {
      box = await l.boundingBox()
      const now = JSON.stringify(box)
      const same = now === last
      last = now
      return same
    }, { intervals: [100] })
    .toBe(true)
  return box!
}

/**
 * 每個編輯器都要有的編輯功能：/ 選單（含圖片、嵌入）、[[ 自動完成、貼上圖片、版面工具列、右鍵版面選單、留言。
 * `where` 只是錯誤訊息裡的名稱。
 */
async function checkEditing(page: Page, ed: Locator, where: string) {
  // 點第一行（行的右半邊是空白）：點編輯器正中間可能剛好點到嵌入的頁面、圖片，視窗大小不同結果就不同
  await ed.locator('.cm-line').first().click()
  await page.keyboard.press('ControlOrMeta+End')

  // / 選單
  await page.keyboard.type('\n\n/h2')
  await choose(page, '標題 2')
  await page.keyboard.type('小節')
  await expect(ed, `${where}：/ 選單`).toContainText('## 小節')

  // [[ 自動完成
  await page.keyboard.type('\n\n[[目')
  await expect(completion(page).filter({ hasText: '目標' }), `${where}：[[ 自動完成`).toHaveCount(1)
  await completion(page).filter({ hasText: '目標' }).click()
  await expect(ed, `${where}：[[ 自動完成`).toContainText('[[目標]]')

  // 貼上圖片
  await page.keyboard.press('Enter')
  await ed.evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, PNG)
  await expect(ed, `${where}：貼上圖片`).toContainText(/!\[pixel\.png\]\(blob:[0-9a-f]{64}\)/)

  // / 選單插入可以設定大小的圖片
  await page.keyboard.type('\n\n/image')
  await choose(page, '圖片（可以設定大小）')
  await page.keyboard.type('說明')
  await expect(ed, `${where}：/ 選單的圖片`).toContainText('![說明|300]()')
  await page.keyboard.press('ControlOrMeta+End') // 不按 Esc：資料列的正文在對話框裡，Esc 會關掉對話框

  // 選取好幾個區塊：版面工具列
  await page.keyboard.press('ControlOrMeta+a')
  await expect(page.getByTestId('layout-toolbar'), `${where}：版面工具列`).toContainText(/已選 \d+ 個區塊/)
  await expect(page.getByTestId('layout-toolbar').getByTestId('toolbar-cards'), `${where}：工具列的「用 AI 出成複習卡片」`).toBeVisible()
  await page.keyboard.press('ControlOrMeta+End')

  // 選取文字：格式工具列（粗體、文字顏色）和快捷鍵
  await page.keyboard.type('\n\n格式文字')
  await page.keyboard.press('Shift+Home')
  await page.getByTestId('format-bold').click()
  await expect(ed, `${where}：格式工具列的粗體`).toContainText('**格式文字**')
  await page.getByTestId('format-color').click()
  await page.getByTestId('format-color-red').click()
  await expect(ed, `${where}：格式工具列的文字顏色`).toContainText('**<span style="color: #d44c47">格式文字</span>**')
  await page.keyboard.press('ControlOrMeta+u')
  await expect(ed, `${where}：Ctrl+U 底線`).toContainText('<span style="color: #d44c47"><u>格式文字</u></span>')
  await page.keyboard.press('ControlOrMeta+End')

  // 右鍵：版面選單
  await ed.locator('.cm-line').first().click({ button: 'right' })
  await expect(page.getByTestId('layout-menu'), `${where}：右鍵版面選單`).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('layout-menu')).toBeHidden()

  // 指令面板（Ctrl+K）的「插入」：對這個編輯器做，插入後焦點回到編輯器
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n\n')
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByTestId('palette-input').fill('標題 3')
  await expect(page.locator('[data-command="insert:h3"]'), `${where}：指令面板`).toHaveAttribute('data-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('command-palette')).toBeHidden()
  // 面板關掉後焦點才回到編輯器（onCloseAutoFocus）：等它回來再打字，不然慢一點的機器（CI 的 macOS）第一個字會打到別的地方
  await expect(ed, `${where}：指令面板關掉後焦點回到編輯器`).toBeFocused()
  await page.keyboard.type('面板插入')
  await expect(ed, `${where}：指令面板的插入`).toContainText('### 面板插入')

  // / 選單嵌入頁面（接著列出筆記和 HTML 頁面；這裡直接打一個不存在的標題）。
  // 放在最後：嵌入的頁面有固定高度，放前面會把後面的格式工具列擠到視窗底部
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n\n/embed')
  await choose(page, '嵌入頁面')
  await page.keyboard.type('某頁')
  await expect(ed, `${where}：/ 選單的嵌入`).toContainText('![[某頁]]')
  await page.keyboard.press('ControlOrMeta+End')

  // 選取文字後留言（工具列的「留言」）：編輯器裡標上底色。面板關掉，不影響後面的檢查
  await page.keyboard.type('\n\n要留言的字')
  await page.keyboard.press('Shift+Home')
  await page.getByTestId('toolbar-comment').click()
  await expect(page.getByTestId('comment-new-input'), `${where}：留言的草稿`).toBeFocused()
  await page.keyboard.type('這是留言')
  await page.keyboard.press('ControlOrMeta+Enter')
  await expect(ed.locator('.cm-sd-comment', { hasText: '要留言的字' }), `${where}：留言的底色`).toHaveCount(1)
  await page.getByTestId('comments-close').click()
  await expect(page.getByTestId('comments-panel')).toHaveCount(0)
  // 收掉選取：選取工具列一直浮著的話（分割模式會延伸到右邊的預覽），會蓋住後面要拖曳的把手
  await ed.locator('.cm-line').first().click()
  await page.keyboard.press('ControlOrMeta+End')
  await expect(page.getByTestId('layout-toolbar')).toHaveCount(0)
}

/** 並排的兩欄：第一欄比第二欄寬幾倍（從畫面上的 flex-grow 讀，來源是正文的 `:::row` 比例）。 */
const colRatio = (row: Locator) =>
  row.locator(':scope > .sd-col').evaluateAll((cols) => {
    const g = cols.map((c) => Number(getComputedStyle(c).flexGrow))
    return g[0]! / g[1]!
  })

/** 拖曳並排區塊中間的分隔線調整欄寬：放開後寫回正文，重新渲染後還是新的寬度。 */
async function checkResize(page: Page, scope: Locator, where: string) {
  const row = scope.locator('.sd-row').first()
  await expect(row, `${where}：並排區塊`).toBeVisible()
  await centerOf(row)
  const before = await colRatio(row)
  const handle = row.getByTestId('row-resizer')
  await expect(handle, `${where}：欄寬分隔線`).toHaveCount(1)
  const h = await stableBox(handle)
  const r = (await row.boundingBox())!
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + r.width * 0.2, h.y + h.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => colRatio(scope.locator('.sd-row').first()), { message: `${where}：拖曳欄寬` }).toBeGreaterThan(before * 1.5)
}

/** 拖曳圖片旁邊的把手調整寬度：放開後寫回正文（`![說明|寬](…)`），重新渲染後是新的寬度。 */
async function checkImageResize(page: Page, scope: Locator, where: string) {
  const img = () => scope.locator('.sd-image-resizable img').first()
  await expect(img(), `${where}：圖片`).toBeVisible()
  await centerOf(img())
  const before = await img().evaluate((el) => el.getBoundingClientRect().width)
  const handle = scope.locator('.sd-image-resizable').first().getByTestId('image-resize')
  await expect(handle, `${where}：調整大小的把手`).toHaveCount(1)
  const h = await stableBox(handle)
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + h.width / 2 + 80, h.y + h.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => img().evaluate((el) => el.getBoundingClientRect().width), { message: `${where}：拖曳調整圖片大小` }).toBeGreaterThan(before + 40)
  await expect(img(), `${where}：寫回正文後重新渲染`).toHaveAttribute('style', /width: \d+px/)
}

/** 置中的圖片兩邊都有把手：拖左邊的往左，兩邊一起變寬（寬度變兩倍才跟得上滑鼠），寫回正文。 */
async function checkCenteredImageResize(page: Page, scope: Locator, where: string) {
  const wrap = scope.locator('.sd-align-center .sd-image-resizable').first()
  const img = () => scope.locator('.sd-align-center .sd-image-resizable img').first()
  await expect(wrap, `${where}：置中的圖片`).toBeVisible()
  await centerOf(wrap)
  await wrap.hover()
  const left = wrap.getByTestId('image-resize-left')
  await expect(left, `${where}：置中的圖片左邊也有把手`).toBeVisible()
  await expect(wrap.getByTestId('image-resize'), `${where}：右邊也有`).toBeVisible()
  const before = await img().evaluate((el) => el.getBoundingClientRect().width)
  const h = await stableBox(left)
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + h.width / 2 - 40, h.y + h.height / 2, { steps: 5 })
  await page.mouse.up()
  await expect.poll(() => img().evaluate((el) => (el as HTMLElement).style.width), { message: `${where}：拖左邊的把手` }).toBe(`${before + 80}px`)
}

/** 滑鼠移到圖片上出現大小選單：選「小」寫回 240px，選「原尺寸」拿掉大小。 */
async function checkImageSizes(scope: Locator, where: string) {
  const wrap = () => scope.locator('.sd-image-resizable').first()
  const width = () => scope.locator('.sd-image-resizable img').first().evaluate((el) => (el as HTMLElement).style.width)
  await wrap().hover()
  await expect(wrap().getByTestId('image-sizes'), `${where}：大小選單`).toBeVisible()
  await wrap().getByTestId('image-size-small').click()
  await expect.poll(width, { message: `${where}：選「小」` }).toBe('240px')
  await wrap().hover()
  await expect(wrap().getByTestId('image-size-small'), `${where}：標出現在的大小`).toHaveAttribute('aria-pressed', 'true')
  await wrap().getByTestId('image-size-original').click()
  await expect.poll(width, { message: `${where}：選「原尺寸」` }).toBe('')
}

/**
 * 拖曳嵌入頁面底部的把手調整高度：放開後寫回正文（`![[頁面|高度]]`），重新渲染後是新的高度；再用標題列的高度選單選回自動。
 * 嵌入的頁面不存在也有外框和把手（框裡是說明），不用另外建 HTML 頁面。
 */
async function checkEmbedResize(page: Page, scope: Locator, where: string) {
  const embed = scope.locator('[data-testid="embed"][data-embed="外部頁"]')
  await expect(embed, `${where}：嵌入的頁面`).toBeVisible()
  await expect(embed, `${where}：沒寫高度是自動高度`).not.toHaveAttribute('data-height')
  await centerOf(embed)
  const box = embed.locator('.sd-embed-content')
  const before = await box.evaluate((el) => el.getBoundingClientRect().height)
  await embed.hover()
  const handle = embed.getByTestId('embed-resize')
  await expect(handle, `${where}：調整高度的把手`).toBeVisible()
  const h = await stableBox(handle)
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2)
  await page.mouse.down()
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2 + 120, { steps: 5 })
  await page.mouse.up()
  await expect(embed, `${where}：寫回正文後重新渲染`).toHaveAttribute('data-height', /^\d+$/)
  await expect.poll(() => box.evaluate((el) => el.getBoundingClientRect().height), { message: `${where}：拖曳調整高度` }).toBeGreaterThan(before + 80)
  // 標題列的高度選單：顯示現在的高度，選「自動高度」拿掉
  const size = embed.getByTestId('embed-size')
  await expect(size, `${where}：高度選單顯示現在的高度`).toHaveValue(/^\d+$/)
  await size.selectOption('')
  await expect(embed, `${where}：高度選單選自動`).not.toHaveAttribute('data-height')
}

/** 點 [[目標]] 會打開「目標」，再用 back() 回到原本的地方。 */
async function checkLinkOpens(page: Page, link: Locator, where: string, back: () => Promise<void>) {
  await centerOf(link)
  await link.click()
  await expect(page.getByTestId('note-title'), `${where}：點連結`).toHaveValue('目標')
  await back()
}

test('每個模式的編輯器都有一樣的編輯功能，預覽的連結都點得開', async () => {
  const { page } = s
  await createNote(page, '目標')

  const modes = await page
    .locator('[data-region="mode-switch"] [role="radio"]')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.testid!.replace(/^mode-/, '')))
  expect(modes.length).toBeGreaterThanOrEqual(4)

  for (const mode of modes) {
    const title = `模式-${mode}`
    await createNote(page, title, `開頭 [[目標]]\n\n![圖](data:image/png;base64,${PNG})\n\n:::row\n左\n|||\n右\n:::\n\n:::center\n![置中|120](data:image/png;base64,${PNG})\n:::\n\n![[外部頁]]\n`)
    await page.keyboard.press('Escape')
    await page.getByTestId(`mode-${mode}`).click()
    // 點連結過去後用「上一頁」回來（每個模式都一樣）
    const back = async () => {
      await page.getByTestId('nav-back').click()
      await expect(page.getByTestId('note-title')).toHaveValue(title)
    }

    const editors = page.locator('[data-editor-display] .cm-content')
    const previews = page.getByTestId('markdown-preview')
    const nEditors = await editors.count()
    const nPreviews = await previews.count()
    expect(nEditors + nPreviews, `${mode} 模式至少要有編輯器或預覽`).toBeGreaterThan(0)

    for (let i = 0; i < nEditors; i++) {
      const ed = editors.nth(i)
      const display = await page.locator('[data-editor-display]').nth(i).getAttribute('data-editor-display')
      await checkEditing(page, ed, `${mode} 模式的編輯器（${display}）`)
      if (display === 'hybrid') {
        await page.getByTestId('note-title').click() // 游標離開，連結才渲染成可以點的樣子
        await checkResize(page, ed, `${mode} 模式的編輯器`)
        await checkImageResize(page, ed, `${mode} 模式的編輯器`)
        await checkImageSizes(ed, `${mode} 模式的編輯器`)
        await checkCenteredImageResize(page, ed, `${mode} 模式的編輯器`)
        await checkEmbedResize(page, ed, `${mode} 模式的編輯器`)
        await checkLinkOpens(page, ed.locator('.cm-sd-wikilink', { hasText: '目標' }).first(), `${mode} 模式的編輯器`, back)
      }
    }
    for (let i = 0; i < nPreviews; i++) {
      // 編輯器裡留過言（只有預覽的模式沒有編輯器）：預覽把那個區塊標出來
      if (nEditors > 0) await expect(previews.nth(i).locator('.sd-commented', { hasText: '要留言的字' }), `${mode} 模式的預覽：有留言的區塊`).toHaveCount(1)
      await checkResize(page, previews.nth(i), `${mode} 模式的預覽`)
      await checkImageResize(page, previews.nth(i), `${mode} 模式的預覽`)
      await checkImageSizes(previews.nth(i), `${mode} 模式的預覽`)
      await checkCenteredImageResize(page, previews.nth(i), `${mode} 模式的預覽`)
      await checkEmbedResize(page, previews.nth(i), `${mode} 模式的預覽`)
      await checkLinkOpens(page, previews.nth(i).locator('.sd-wikilink', { hasText: '目標' }).first(), `${mode} 模式的預覽`, back)
    }
  }
})

test('資料列的正文也有一樣的編輯功能', async () => {
  const { page } = s
  await createNote(page, '目標')
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('任務')
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill('寫報告')

  const ed = row.locator('[data-editor-display] .cm-content')
  await expect(ed).toBeVisible()
  await checkEditing(page, ed, '資料列正文')
  await row.getByTestId('row-title').click()
  await checkLinkOpens(page, ed.locator('.cm-sd-wikilink', { hasText: '目標' }).first(), '資料列正文', async () => {})
  await expect(editor(page)).toBeVisible()
})

test('資料列展開成整頁：每個模式的編輯器都有一樣的編輯功能，預覽看得到內容', async () => {
  const { page } = s
  await createNote(page, '目標')
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill('任務')
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill('寫報告')
  await row.getByTestId('row-expand').click()
  await expect(row).toHaveAttribute('data-layout', 'page')

  const modes = await row
    .locator('[data-region="mode-switch"] [role="radio"]')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.testid!.replace(/^mode-/, '')))
  expect(modes.length).toBeGreaterThanOrEqual(4)

  let edited = false
  for (const mode of modes) {
    await row.getByTestId(`mode-${mode}`).click()
    const editors = row.locator('[data-editor-display] .cm-content')
    const previews = row.getByTestId('markdown-preview')
    await expect(editors.or(previews).first(), `資料列整頁的 ${mode} 模式要有編輯器或預覽`).toBeVisible()
    const nEditors = await editors.count()
    for (let i = 0; i < nEditors; i++) {
      const display = await row.locator('[data-editor-display]').nth(i).getAttribute('data-editor-display')
      // 每個模式用的是同一列的正文：先清掉上一個模式寫的，檢查才不會數到上一輪的內容
      await editors.nth(i).locator('.cm-line').first().click()
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.press('Backspace')
      await checkEditing(page, editors.nth(i), `資料列整頁 ${mode} 模式的編輯器（${display}）`)
      edited = true
    }
    // 前面的模式寫進去的內容，預覽渲染得出來
    if (edited) for (const pv of await previews.all()) await expect(pv.locator('h2', { hasText: '小節' }).first(), `資料列整頁 ${mode} 模式的預覽`).toBeVisible()
  }
  // 標題、欄位每個模式都在
  await expect(row.getByTestId('row-title')).toHaveValue('寫報告')
})
