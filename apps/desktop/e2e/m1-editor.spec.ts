import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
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

async function newFolder(page: Page, name: string) {
  await page.getByTestId('new-folder').click()
  const input = page.getByRole('textbox', { name: 'rename' })
  await input.fill(name)
  await input.press('Enter')
  await expect(treeItem(page, name)).toBeVisible()
}

test('檔案樹：資料夾、拖曳移動、改名、垃圾桶與還原', async () => {
  const { page } = s
  await createNote(page, '筆記甲')
  await newFolder(page, '專案')
  await treeItem(page, '筆記甲').dragTo(treeItem(page, '專案'))
  // 拖進資料夾後，筆記顯示在資料夾底下（縮排）
  const folderLi = page.getByRole('treeitem').filter({ has: treeItem(page, '專案') })
  await expect(folderLi.getByRole('group').locator('.sd-tree-title', { hasText: '筆記甲' })).toBeVisible()

  // 右鍵改名
  await treeItem(page, '筆記甲').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '重新命名' }).click()
  await page.getByRole('textbox', { name: 'rename' }).fill('筆記乙')
  await page.keyboard.press('Enter')
  await expect(treeItem(page, '筆記乙')).toBeVisible()

  // 丟進垃圾桶再還原
  await treeItem(page, '專案').click({ button: 'right' })
  await page.getByRole('menuitem', { name: '移到垃圾桶' }).click()
  await expect(treeItem(page, '專案')).toHaveCount(0)
  await page.getByTestId('trash-toggle').click()
  const trashItem = page.getByTestId('trash-item').filter({ hasText: '專案' })
  await expect(trashItem).toBeVisible()
  await trashItem.getByRole('button', { name: '還原' }).click()
  await expect(treeItem(page, '專案')).toBeVisible()
  await expect(page.getByTestId('trash-item')).toHaveCount(0)
})

test('檔案樹：資料夾排在前面、頁面在後面，中間有分隔線；拖曳只能排在同一組裡', async () => {
  const { page } = s
  const titles = page.locator('[role="tree"] > li [data-testid="tree-item"] .sd-tree-title')
  const rootTitles = () => page.locator('[role="tree"] > li > [data-testid="tree-item"] .sd-tree-title')
  await createNote(page, '筆記甲')
  await expect(page.getByTestId('tree-group-divider')).toHaveCount(0)
  await newFolder(page, '專案')
  // 新的工作區有一篇「開始使用」
  await expect(rootTitles()).toHaveText(['專案', '開始使用', '筆記甲'])
  await expect(page.getByTestId('tree-group-divider')).toHaveCount(1)
  await createNote(page, '筆記丙')
  await expect(rootTitles()).toHaveText(['專案', '開始使用', '筆記甲', '筆記丙'])

  // 同一組裡照常排：拖到「開始使用」的上半部 → 排在它前面
  await treeItem(page, '筆記丙').dragTo(treeItem(page, '開始使用'), { targetPosition: { x: 40, y: 3 } })
  await expect(rootTitles()).toHaveText(['專案', '筆記丙', '開始使用', '筆記甲'])
  // 資料夾拖到頁面上：放不下，不會動
  await treeItem(page, '專案').dragTo(treeItem(page, '筆記甲'), { targetPosition: { x: 40, y: 3 } })
  await expect(rootTitles()).toHaveText(['專案', '筆記丙', '開始使用', '筆記甲'])
  // 頁面拖到資料夾的邊上：只能放進去
  await treeItem(page, '筆記甲').dragTo(treeItem(page, '專案'), { targetPosition: { x: 40, y: 3 } })
  await expect(rootTitles()).toHaveText(['專案', '筆記丙', '開始使用'])
  await expect(titles).toHaveText(['專案', '筆記甲', '筆記丙', '開始使用'])
})

test('live preview：標題、Mermaid 圖表', async () => {
  const { page } = s
  await createNote(page, '圖表', '# 大標題\n\n```mermaid\nflowchart LR\n  A[開始] --> B[結束]\n```\n\n最後一行')
  await expect(page.locator('.cm-sd-h1')).toBeVisible()
  // 游標在最後一行，Mermaid 區塊顯示成 SVG
  await expect(page.getByTestId('mermaid-preview').locator('svg')).toBeVisible()
  await expect(page.getByTestId('mermaid-preview')).toContainText('開始')
})

test('[[連結]]：點擊後打開；不存在時自動建立', async () => {
  const { page } = s
  await createNote(page, '目標筆記', '我是目標')
  await createNote(page, '來源', '請看 [[目標筆記]] 和 [[還不存在]]\n\n')
  await page.locator('.cm-sd-wikilink', { hasText: '目標筆記' }).click()
  await expect(page.getByTestId('note-title')).toHaveValue('目標筆記')

  await treeItem(page, '來源').click()
  await page.locator('.cm-sd-wikilink', { hasText: '還不存在' }).click()
  await expect(page.getByTestId('note-title')).toHaveValue('還不存在')
  await expect(treeItem(page, '還不存在')).toBeVisible()
})

test('貼上圖片：存成 blob，重開後還看得到', async () => {
  const { page } = s
  await createNote(page, '有圖', '圖片如下：\n')
  // 1×1 的 PNG
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  await editor(page).evaluate((el, b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const dt = new DataTransfer()
    dt.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  }, png)
  await expect(editor(page)).toContainText(/!\[pixel\.png\]\(blob:[0-9a-f]{64}\)/)
  await page.keyboard.press('Enter')
  await page.keyboard.type('圖片之後')
  const img = page.locator('.cm-sd-image img')
  await expect(img).toHaveAttribute('src', /^blob:/)
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)
  await settle(page)

  await s.app.close()
  s = await launch(s.userData)
  await expect(s.page.getByTestId('note-title')).toHaveValue('有圖')
  await expect.poll(() => s.page.locator('.cm-sd-image img').evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)
})

test('貼上和拖曳圖片：混合、原始碼、分割模式都能用', async () => {
  const { page } = s
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  for (const mode of ['live', 'source', 'split'] as const) {
    await createNote(page, `圖片-${mode}`, '開頭')
    if (mode !== 'live') await page.getByTestId(`mode-${mode}`).click()
    const ed = mode === 'split' ? page.locator('[data-testid="split-editor"] .cm-content') : editor(page)
    await ed.click()
    await page.keyboard.press('ControlOrMeta+End')
    for (const kind of ['paste', 'drop'] as const) {
      await ed.evaluate(
        (el, a) => {
          const bytes = Uint8Array.from(atob(a.png), (c) => c.charCodeAt(0))
          const dt = new DataTransfer()
          dt.items.add(new File([bytes], `${a.kind}.png`, { type: 'image/png' }))
          el.dispatchEvent(
            a.kind === 'paste'
              ? new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
              : new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }),
          )
        },
        { png, kind },
      )
      await expect(ed, `${mode} 模式的 ${kind}`).toContainText(new RegExp(`!\\[${kind}\\.png\\]\\(blob:[0-9a-f]{64}\\)`))
    }
    // 分割模式右邊的預覽看得到圖片
    if (mode === 'split') {
      await expect.poll(() => page.getByTestId('markdown-preview').locator('img').first().evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(1)
    }
  }
})

test('快速切換（Ctrl+P）', async () => {
  const { page } = s
  await createNote(page, '蘋果')
  await createNote(page, '香蕉')
  await page.keyboard.press('Control+p')
  await page.getByTestId('switcher-input').fill('蘋')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('note-title')).toHaveValue('蘋果')
})

test('建立與切換工作區，資料互相隔離', async () => {
  const { page } = s
  await createNote(page, '工作區一的筆記')
  // 設定頁顯示 App 版本（建置時從 package.json 寫入）和平台
  const { version } = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }
  await page.getByTestId('open-settings').click()
  await page.getByTestId('settings-nav-about').click()
  await expect(page.getByTestId('app-version')).toHaveText(`v${version}`)
  await expect(page.getByTestId('app-platform')).toHaveText('桌面版')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('settings-dialog')).toBeHidden()
  await page.getByTestId('workspace-switcher').click()
  await page.getByRole('menuitem', { name: /建立工作區/ }).click()
  await page.getByRole('dialog').getByRole('textbox').fill('第二個')
  await page.getByRole('dialog').getByRole('button', { name: '建立' }).click()
  await expect(page.getByTestId('workspace-name')).toHaveText('第二個')
  await expect(treeItem(page, '工作區一的筆記')).toHaveCount(0)

  await page.getByTestId('workspace-switcher').click()
  await page.getByRole('menuitemradio', { name: '我的工作區' }).click()
  await expect(page.getByTestId('workspace-name')).toHaveText('我的工作區')
  await expect(treeItem(page, '工作區一的筆記')).toBeVisible()
})
