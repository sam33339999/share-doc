import { expect, test, type Locator, type Page } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { settle, treeItem } from './helpers'

let s: Launched
test.beforeEach(async () => {
  s = await launch()
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
})

async function newDatabase(page: Page, title: string) {
  await page.getByTestId('new-database').click()
  await expect(page.getByTestId('database-page')).toBeVisible()
  const t = page.getByTestId('note-title')
  await t.fill(title)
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
  await expect(page.getByTestId('column-header').filter({ hasText: name })).toBeVisible()
}

/** 在表格新增一列並填標題（新增後會打開 Row Page，關掉再填表格）。 */
async function addRow(page: Page, title: string) {
  await page.getByTestId('new-row').click()
  const row = page.getByTestId('row-page')
  await row.getByTestId('row-title').fill(title)
  await page.keyboard.press('Escape')
  await expect(row).toBeHidden()
  await expect(rowByTitle(page, title)).toBeVisible()
}

const rowByTitle = (page: Page, title: string) =>
  page.getByTestId('table-row').filter({ has: page.locator(`[data-testid="title-input"][value="${title}"]`) })

async function fillCell(page: Page, title: string, colIndex: number, value: string) {
  const cell = rowByTitle(page, title).getByRole('cell').nth(colIndex).locator('input')
  await cell.fill(value)
  await cell.press('Enter')
}

/**
 * 用滑鼠把看板卡片拖到另一欄（dnd-kit 要先移動超過 5px 才會開始拖曳）。
 * 視窗窄的時候看板會橫向捲動（CI 的 Windows 螢幕只有 1024×768），page.mouse 不會自己捲，
 * 所以先把卡片和目標欄捲進畫面再算座標。
 */
async function dragCard(page: Page, card: Locator, target: Locator) {
  // Radix 的對話框關閉後，body 的 pointer-events: none 要等動畫結束才拿掉；在那之前按下滑鼠不會開始拖曳
  await expect(page.locator('body')).not.toHaveCSS('pointer-events', 'none')
  await target.scrollIntoViewIfNeeded()
  await card.scrollIntoViewIfNeeded()
  const from = (await card.boundingBox())!
  const to = (await target.boundingBox())!
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(from.x + from.width / 2 + 20, from.y + 20, { steps: 5 })
  await page.mouse.move(to.x + to.width / 2, to.y + to.height - 30, { steps: 15 })
  await page.mouse.up()
}

const titles = (page: Page) => page.getByTestId('table-row').getByTestId('title-input').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))

test('表格：新增欄位與資料、formula、篩選、排序', async () => {
  const { page } = s
  await newDatabase(page, '水果')
  await addProp(page, '價格', '數字')
  await addProp(page, '數量', '數字')
  await addProp(page, '小計', '公式', async () => {
    await page.getByTestId('formula-input').fill('prop("價格") * prop("數量")')
    await expect(page.getByTestId('formula-status')).toContainText('公式正確')
  })
  await addRow(page, '蘋果')
  await addRow(page, '香蕉')
  await addRow(page, '芒果')
  await fillCell(page, '蘋果', 1, '30')
  await fillCell(page, '蘋果', 2, '2')
  await fillCell(page, '香蕉', 1, '10')
  await fillCell(page, '香蕉', 2, '5')
  await fillCell(page, '芒果', 1, '80')
  await fillCell(page, '芒果', 2, '1')
  await expect(rowByTitle(page, '蘋果').getByRole('cell').nth(3)).toHaveText('60')
  await expect(rowByTitle(page, '香蕉').getByRole('cell').nth(3)).toHaveText('50')

  // 依小計遞減排序（計算在 Rust 端）
  await page.getByTestId('sort-button').click()
  await page.getByTestId('add-sort').click()
  await page.getByTestId('sort-prop').selectOption({ label: '小計' })
  await page.getByTestId('sort-dir').selectOption('desc')
  await page.keyboard.press('Escape')
  await expect.poll(() => titles(page)).toEqual(['芒果', '蘋果', '香蕉'])

  // 篩選：價格 ≥ 20
  await page.getByTestId('filter-button').click()
  await page.getByTestId('add-filter').click()
  await page.getByTestId('filter-prop').selectOption({ label: '價格' })
  await page.getByTestId('filter-op').selectOption('gte')
  await page.getByTestId('filter-value').fill('20')
  await page.keyboard.press('Escape')
  await expect.poll(() => titles(page)).toEqual(['芒果', '蘋果'])
  await expect(page.getByTestId('row-count')).toHaveText('2 / 3 筆')

  // 重開後資料與檢視設定都還在
  await settle(page)
  await s.app.close()
  s = await launch(s.userData)
  await expect(s.page.getByTestId('database-page')).toBeVisible()
  await expect.poll(() => titles(s.page)).toEqual(['芒果', '蘋果'])
  await expect(rowByTitle(s.page, '芒果').getByRole('cell').nth(3)).toHaveText('80')
})

test('單選欄位、看板拖曳改變狀態、Row Page 正文', async () => {
  const { page } = s
  await newDatabase(page, '任務')
  await addProp(page, '狀態', '單選')
  await addRow(page, '寫文件')
  await addRow(page, '修 bug')

  // 在儲存格裡直接建立選項
  const pick = async (title: string, option: string) => {
    await rowByTitle(page, title).getByRole('cell').nth(1).locator('button').click()
    await page.getByPlaceholder('搜尋或建立選項…').fill(option)
    await page.getByRole('option', { name: new RegExp(`(建立「${option}」|^${option}$)`) }).first().click()
    await page.keyboard.press('Escape')
  }
  await pick('寫文件', '待辦')
  await pick('修 bug', '進行中')
  await expect(rowByTitle(page, '寫文件').getByRole('cell').nth(1)).toHaveText('待辦')

  // 看板
  await page.getByTestId('add-view').click()
  await page.getByTestId('add-board').click()
  await expect(page.getByTestId('board-view')).toBeVisible()
  const col = (name: string) => page.getByTestId('board-column').filter({ has: page.getByText(name, { exact: true }) })
  await expect(col('待辦').getByTestId('board-card')).toHaveText(/寫文件/)
  // 拖曳：寫文件 → 進行中
  await dragCard(page, col('待辦').getByTestId('board-card').first(), col('進行中'))
  await expect(col('進行中').getByTestId('board-card')).toHaveCount(2)
  await expect(col('待辦').getByTestId('board-card')).toHaveCount(0)

  // 點開卡片 → Row Page，寫正文
  await col('進行中').getByTestId('board-card').filter({ hasText: '修 bug' }).click()
  const rp = page.getByTestId('row-page')
  await expect(rp.getByTestId('row-title')).toHaveValue('修 bug')
  await rp.locator('.cm-content').click()
  await page.keyboard.type('重現步驟：\n- [ ] 第一步')
  await expect(rp.locator('.cm-content')).toContainText('重現步驟')
  await page.keyboard.press('Escape')

  // 切回表格，狀態欄跟著改變
  await page.getByTestId('view-tab').first().click()
  await expect(rowByTitle(page, '寫文件').getByRole('cell').nth(1)).toHaveText('進行中')
})

test('看板依多選欄位分組：一張卡片出現在多欄，拖曳只換掉來源欄的選項', async () => {
  const { page } = s
  await newDatabase(page, '專案')
  await addProp(page, '標籤', '多選')
  await addRow(page, '官網')
  await addRow(page, 'API')

  const tag = async (title: string, options: string[]) => {
    await rowByTitle(page, title).getByRole('cell').nth(1).locator('button').click()
    for (const option of options) {
      await page.getByPlaceholder('搜尋或建立選項…').fill(option)
      await page.getByRole('option', { name: new RegExp(`(建立「${option}」|^${option}$)`) }).first().click()
    }
    await page.keyboard.press('Escape')
  }
  await tag('官網', ['前端', '後端'])
  await tag('API', ['前端'])

  // 沒有單選欄位時，看板預設用多選欄位分組
  await page.getByTestId('add-view').click()
  await page.getByTestId('add-board').click()
  await expect(page.getByTestId('board-view')).toBeVisible()
  // 欄名用標題列比對：卡片上也會顯示其他欄的選項
  const col = (name: string) =>
    page.getByTestId('board-column').filter({ has: page.getByTestId('board-column-label').getByText(name, { exact: true }) })
  const cards = (name: string) => col(name).getByTestId('board-card')
  await expect(cards('前端')).toHaveText([/官網/, /API/])
  await expect(cards('後端')).toHaveText([/官網/])
  // 卡片上顯示這一欄以外的選項
  await expect(cards('前端').filter({ hasText: '官網' })).toContainText('後端')
  await expect(cards('後端').filter({ hasText: '官網' })).toContainText('前端')

  // API：前端 → 後端
  await dragCard(page, cards('前端').filter({ hasText: 'API' }), col('後端'))
  await expect(cards('後端')).toHaveCount(2)
  await expect(cards('前端')).toHaveText([/官網/])

  // 官網：前端 → 無（只移除「前端」，「後端」保留）
  await dragCard(page, cards('前端').first(), col('無'))
  await expect(cards('前端')).toHaveCount(0)
  await expect(cards('無')).toHaveCount(0)
  await expect(cards('後端')).toHaveCount(2)

  // 在「前端」欄新增卡片，新列的標籤就是「前端」
  await col('前端').getByTestId('board-add').click()
  await expect(page.getByTestId('row-page')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(cards('前端')).toHaveCount(1)

  // 切回表格確認值
  await page.getByTestId('view-tab').first().click()
  await expect(rowByTitle(page, '官網').getByRole('cell').nth(1)).toHaveText('後端')
  await expect(rowByTitle(page, 'API').getByRole('cell').nth(1)).toHaveText('後端')
})

test('看板依「只能連一筆」的關聯分組：欄就是另一個資料庫的資料列', async () => {
  const { page } = s
  await newDatabase(page, '狀態')
  await addRow(page, 'backlog')
  await addRow(page, 'ing')
  await addRow(page, 'done')

  await newDatabase(page, 'tasks')
  await addProp(page, '狀態', '關聯', async () => {
    await page.getByTestId('relation-target').click()
    await page.getByRole('option', { name: '狀態' }).click()
    await page.getByTestId('relation-single').click()
  })
  await addRow(page, '寫文件')
  await addRow(page, '修 bug')

  // 只能連一筆：選另一筆會取代原本的，選完選單就關掉
  const setStatus = async (title: string, status: string) => {
    await rowByTitle(page, title).getByRole('cell').nth(1).locator('button').click()
    await page.getByRole('option', { name: status, exact: true }).click()
    await expect(page.getByPlaceholder('搜尋資料列…')).toBeHidden()
  }
  await setStatus('寫文件', 'ing')
  await setStatus('寫文件', 'done')
  await expect(rowByTitle(page, '寫文件').getByRole('cell').nth(1)).toHaveText('done')
  await setStatus('修 bug', 'backlog')

  // 看板：沒有單選、多選欄位時預設用關聯分組；欄的順序照「狀態」資料庫的列順序
  await page.getByTestId('add-view').click()
  await page.getByTestId('add-board').click()
  await expect(page.getByTestId('board-view')).toBeVisible()
  await expect(page.getByTestId('board-column-label')).toHaveText([/^backlog/, /^ing/, /^done/, /^無/])
  const col = (name: string) =>
    page.getByTestId('board-column').filter({ has: page.getByTestId('board-column-label').getByText(name, { exact: true }) })
  const cards = (name: string) => col(name).getByTestId('board-card')
  await expect(cards('done')).toHaveText([/寫文件/])
  await expect(cards('backlog')).toHaveText([/修 bug/])

  // 拖曳就是搬家
  await dragCard(page, cards('done').first(), col('ing'))
  await expect(cards('ing')).toHaveText([/寫文件/])
  await expect(cards('done')).toHaveCount(0)

  // 在「狀態」資料庫新增一列，看板就多一欄
  await treeItem(page, '狀態').click()
  await addRow(page, 'review')
  await treeItem(page, 'tasks').click()
  await page.getByTestId('view-tab').nth(1).click()
  await expect(page.getByTestId('board-column-label')).toHaveText([/^backlog/, /^ing/, /^done/, /^review/, /^無/])

  // 切回表格確認值
  await page.getByTestId('view-tab').first().click()
  await expect(rowByTitle(page, '寫文件').getByRole('cell').nth(1)).toHaveText('ing')
})

test('關聯（relation）與彙總（rollup）跨資料庫', async () => {
  const { page } = s
  await newDatabase(page, '任務表')
  await addProp(page, '工時', '數字')
  await addRow(page, '設計')
  await addRow(page, '開發')
  await fillCell(page, '設計', 1, '3')
  await fillCell(page, '開發', 1, '8')

  await newDatabase(page, '專案表')
  await addProp(page, '任務', '關聯', async () => {
    await page.getByTestId('relation-target').click()
    await page.getByRole('option', { name: '任務表' }).click()
  })
  await addProp(page, '總工時', '彙總', async () => {
    await page.getByTestId('rollup-relation').click()
    await page.getByRole('option', { name: '任務' }).click()
    await page.getByTestId('rollup-target').click()
    await page.getByRole('option', { name: '工時' }).click()
    await page.getByTestId('rollup-fn').click()
    await page.getByRole('option', { name: '加總' }).click()
  })
  await addRow(page, '官網')
  await rowByTitle(page, '官網').getByRole('cell').nth(1).locator('button').click()
  await page.getByRole('option', { name: '設計' }).click()
  await page.getByRole('option', { name: '開發' }).click()
  await page.keyboard.press('Escape')
  await expect(rowByTitle(page, '官網').getByRole('cell').nth(1)).toContainText('設計')
  await expect(rowByTitle(page, '官網').getByRole('cell').nth(2)).toHaveText('11')

  // 改目標資料庫的值，rollup 跟著更新
  await treeItem(page, '任務表').click()
  await fillCell(page, '開發', 1, '10')
  await treeItem(page, '專案表').click()
  await expect(rowByTitle(page, '官網').getByRole('cell').nth(2)).toHaveText('13')
})
