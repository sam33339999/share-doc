import { expect, test, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { treeItem } from './helpers'

// 資料庫 P1：人員、檔案欄位，列表、相簿檢視，list 函式（map / filter / let）。

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

// 1×1 的 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

async function newDatabase(page: Page, title: string) {
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  await page.getByTestId('note-title').fill(title)
  await expect(treeItem(page, title)).toBeVisible()
}

async function addProp(page: Page, name: string, type: string, configure?: () => Promise<void>) {
  await page.getByTestId('add-prop').click()
  const dlg = page.getByTestId('property-dialog')
  await dlg.getByTestId('prop-name').fill(name)
  await dlg.getByTestId('prop-type').click()
  await page.getByRole('option', { name: type, exact: true }).click()
  if (configure) await configure()
  await dlg.getByTestId('prop-save').click()
  await expect(dlg).toBeHidden()
}

async function addRow(page: Page, title: string) {
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill(title)
  await page.keyboard.press('Escape')
  await expect(row).toBeHidden()
}

/** 開一個工具列的 popover：上一個選單（新增檢視）關閉時會把焦點還回去，可能把剛打開的 popover 又關掉，所以等選單完全消失再開。 */
async function openTool(page: Page, testId: string) {
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none')
  await page.getByTestId(testId).click()
}

const row = (page: Page, title: string) =>
  page.getByTestId('table-row').filter({ has: page.locator(`[data-testid="title-input"][value="${title}"]`) })
const cell = (page: Page, title: string, col: number) => row(page, title).getByRole('cell').nth(col)

/** 在人員儲存格裡選人（不在清單裡的就新增）。 */
async function pickPeople(page: Page, title: string, names: string[]) {
  await cell(page, title, 1).locator('button').first().click()
  const search = page.getByPlaceholder('搜尋或新增人員…')
  for (const n of names) {
    await search.fill(n)
    await page.getByRole('option', { name: new RegExp(`(新增「${n}」|${n})`) }).first().click()
  }
  await page.keyboard.press('Escape')
}

test('人員欄位、list 函式、篩選；設定頁改名和刪除人員', async () => {
  const { page } = s
  await newDatabase(page, '專案')
  await addProp(page, '負責人', '人員')
  await addProp(page, '名單', '公式', async () => {
    await page.getByTestId('formula-input').fill('join(map(prop("負責人"), concat("@", current)), " ")')
    await expect(page.getByTestId('formula-status')).toContainText('公式正確')
  })
  await addProp(page, '人數', '公式', async () => {
    await page.getByTestId('formula-input').fill('let(n, length(filter(prop("負責人"), current != "Amy")), n * 10)')
    await expect(page.getByTestId('formula-status')).toContainText('公式正確')
  })
  await addRow(page, '設計')
  await addRow(page, '實作')
  await pickPeople(page, '設計', ['小明', 'Amy'])
  await pickPeople(page, '實作', ['小明']) // 已經在清單裡：直接選
  await expect(cell(page, '設計', 1).getByTestId('person-name')).toHaveText(['小明', 'Amy'])
  await expect(cell(page, '設計', 2)).toHaveText('@小明 @Amy')
  await expect(cell(page, '設計', 3)).toHaveText('10')
  await expect(cell(page, '實作', 2)).toHaveText('@小明')

  // 篩選：負責人包含 Amy
  await page.getByTestId('filter-button').click()
  await page.getByTestId('add-filter').click()
  await page.getByTestId('filter-prop').selectOption({ label: '負責人' })
  await page.getByTestId('filter-value').selectOption({ label: 'Amy' })
  await expect(page.getByTestId('row-count')).toHaveText('1 / 2 筆')
  await page.getByTestId('filter-row').getByRole('button').click()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('row-count')).toHaveText('2 筆')

  // 看板：用人員分組，同一列會出現在每個負責人的欄
  await page.getByTestId('add-view').click()
  await page.getByTestId('add-board').click()
  await openTool(page, 'group-button')
  await page.getByTestId('group-select').selectOption({ label: '負責人' })
  await page.keyboard.press('Escape')
  // 欄名後面是卡片數
  await expect(page.getByTestId('board-column-label')).toHaveText(['Amy1', '小明2', '無0'])
  const col = (name: string) => page.getByTestId('board-column').filter({ has: page.getByTestId('board-column-label').filter({ hasText: new RegExp(`^${name}\\d+$`) }) })
  await expect(col('小明').getByTestId('board-card')).toHaveCount(2)
  await expect(col('Amy').getByTestId('board-card')).toHaveText([/設計/])
  // 卡片上顯示其他負責人（不重複顯示所在的這一欄）
  await expect(col('Amy').getByTestId('board-card').getByTestId('person-name')).toHaveText(['小明'])
  await page.getByTestId('view-tab').first().click()

  // 設定頁：改名、刪除人員
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-workspace').click()
  const names = page.getByTestId('people-name')
  await expect(names).toHaveCount(2)
  await names.nth(1).fill('小明明') // 依名稱排序：Amy、小明
  await names.nth(1).press('Enter')
  await page.getByTestId('people-item').filter({ has: page.locator('input[value="Amy"]') }).getByTestId('people-delete').click()
  await expect(names).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(cell(page, '設計', 2)).toHaveText('@小明明')
  await expect(cell(page, '實作', 2)).toHaveText('@小明明')
})

test('檔案欄位、列表和相簿檢視（封面用檔案欄位的第一張圖）', async () => {
  const { page } = s
  await newDatabase(page, '素材')
  await addProp(page, '附件', '檔案')
  await addRow(page, '封面圖')
  await addRow(page, '文件')

  // 加入檔案：沒有開同步，狀態是「只在這台」
  await cell(page, '封面圖', 1).locator('button').first().click()
  const pop = page.getByTestId('file-popover')
  await pop.getByTestId('file-input').setInputFiles([
    { name: 'cover.png', mimeType: 'image/png', buffer: PNG },
    { name: '規格.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
  ])
  await expect(pop.getByTestId('file-item')).toHaveCount(2)
  await expect(pop.getByTestId('file-status').first()).toHaveText('只在這台（沒有同步）')
  await expect(pop.locator('img')).toHaveCount(1) // 圖片有縮圖
  await page.keyboard.press('Escape')
  await expect(cell(page, '封面圖', 1).getByTestId('file-chip')).toHaveText(['cover.png', '規格.pdf'])

  // 移除一個
  await cell(page, '封面圖', 1).locator('button').first().click()
  await pop.getByTestId('file-item').filter({ hasText: '規格.pdf' }).getByTestId('file-remove').click()
  await page.keyboard.press('Escape')
  await expect(cell(page, '封面圖', 1).getByTestId('file-chip')).toHaveText(['cover.png'])

  // 列表：預設只有標題，勾選後顯示附件
  await page.getByTestId('add-view').click()
  await page.getByTestId('add-list').click()
  const list = page.getByTestId('list-view')
  await expect(list.getByTestId('list-row-title')).toHaveText(['封面圖', '文件'])
  await expect(list.getByTestId('file-chip')).toHaveCount(0)
  await openTool(page, 'props-button')
  await page.getByTestId('prop-toggle').filter({ hasText: '附件' }).getByRole('checkbox').click()
  await page.keyboard.press('Escape')
  await expect(list.getByTestId('file-chip')).toHaveText(['cover.png'])
  await list.getByTestId('list-row-title').filter({ hasText: '文件' }).click()
  await expect(page.getByTestId('row-page').getByTestId('row-title')).toHaveValue('文件')
  await page.keyboard.press('Escape')

  // 相簿：有檔案欄位時預設用它當封面
  await page.getByTestId('add-view').click()
  await page.getByTestId('add-gallery').click()
  const gallery = page.getByTestId('gallery-view')
  await expect(gallery.getByTestId('gallery-card')).toHaveCount(2)
  const cover = gallery.getByTestId('gallery-card').filter({ hasText: '封面圖' }).getByTestId('gallery-cover').locator('img')
  await expect.poll(() => cover.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)
  await expect(gallery.getByTestId('gallery-card').filter({ hasText: '文件' }).getByTestId('gallery-cover')).toHaveCount(0)
  await expect(gallery.getByTestId('gallery-card').filter({ hasText: '文件' }).getByTestId('gallery-cover-empty')).toHaveCount(1)

  // 換成「正文的第一張圖」：兩列的正文都沒有圖
  await openTool(page, 'cover-button')
  await page.getByTestId('cover-select').selectOption('body')
  await page.keyboard.press('Escape')
  await expect(gallery.getByTestId('gallery-cover')).toHaveCount(0)
  await expect(gallery.getByTestId('gallery-cover-empty')).toHaveCount(2)

  // 不顯示封面
  await openTool(page, 'cover-button')
  await page.getByTestId('cover-select').selectOption('')
  await page.keyboard.press('Escape')
  await expect(gallery.getByTestId('gallery-cover-empty')).toHaveCount(0)
})

test('圖片欄位：儲存格顯示縮圖、不是圖片的檔案不收、相簿預設用它當封面', async () => {
  const { page } = s
  await newDatabase(page, '商品')
  await addProp(page, '附件', '檔案')
  await addProp(page, '照片', '圖片')
  await addRow(page, '杯子')

  await cell(page, '杯子', 2).locator('button').first().click()
  const pop = page.getByTestId('file-popover')
  await expect(pop).toContainText('還沒有圖片')
  await pop.getByTestId('file-input').setInputFiles([
    { name: 'front.png', mimeType: 'image/png', buffer: PNG },
    { name: '規格.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
  ])
  // 只收圖片
  await expect(page.getByText('「規格.pdf」不是圖片，無法加入')).toBeVisible()
  await expect(pop.getByTestId('file-item')).toHaveText([/front\.png/])
  await page.keyboard.press('Escape')

  // 儲存格裡直接是縮圖，不是檔名
  const thumb = cell(page, '杯子', 2).getByTestId('image-thumb')
  await expect(thumb).toHaveCount(1)
  await expect.poll(() => thumb.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)
  await expect(cell(page, '杯子', 2).getByTestId('file-chip')).toHaveCount(0)

  // 相簿：有圖片欄位時用它當封面（排在檔案欄位前面）
  await page.getByTestId('add-view').click()
  await page.getByTestId('add-gallery').click()
  const cover = page.getByTestId('gallery-view').getByTestId('gallery-card').getByTestId('gallery-cover').locator('img')
  await expect.poll(() => cover.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)
})
