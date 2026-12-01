import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { cleanup, launch, type Launched } from './fixtures'
import { createNote, editor, treeItem } from './helpers'

let s: Launched
let out: string
test.beforeEach(async () => {
  out = join(mkdtempSync(join(tmpdir(), 'sd-e2e-mirror-')), 'mirror')
  s = await launch(undefined, { SD_TEST_MIRROR_DIR: out })
})
test.afterEach(async () => {
  await s.app.close()
  cleanup(s.userData)
  rmSync(join(out, '..'), { recursive: true, force: true })
})

const file = (name: string) => join(out, name)
const read = (name: string) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : null)

test('鏡像資料夾：修改後自動寫出 Markdown，改名跟著變，重開後繼續', async () => {
  const { page } = s
  await createNote(page, '鏡像筆記', '第一行')

  await page.getByTestId('workspace-switcher').click()
  await page.getByTestId('toggle-mirror').click()
  await expect(page.getByText(out)).toBeVisible() // toast 顯示資料夾
  await expect.poll(() => read('鏡像筆記.md')).toBe('第一行')

  // 繼續打字：一小段時間後寫出
  // 先確定編輯器拿到焦點、游標在最後，Enter 分開按（macOS 的 CI 上換行偶爾被吃掉）
  await editor(page).click()
  await expect(editor(page)).toBeFocused()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await expect(editor(page).locator('.cm-line')).toHaveCount(2)
  await page.keyboard.type('第二行')
  await expect.poll(() => read('鏡像筆記.md')).toBe('第一行\n第二行')

  // 改名：舊檔刪掉
  await page.getByTestId('note-title').fill('新名字')
  await expect.poll(() => read('新名字.md')).toBe('第一行\n第二行')
  // 先寫新檔再刪舊檔，中間有一小段時間兩個都在
  await expect.poll(() => read('鏡像筆記.md')).toBeNull()

  // 重開 App：鏡像設定還在，修改照樣寫出
  await s.app.close()
  s = await launch(s.userData, { SD_TEST_MIRROR_DIR: out })
  await expect(treeItem(s.page, '新名字')).toBeVisible()
  await treeItem(s.page, '新名字').click()
  await editor(s.page).click()
  await s.page.keyboard.press('ControlOrMeta+End')
  await s.page.keyboard.type('\n重開後')
  await expect.poll(() => read('新名字.md')).toBe('第一行\n第二行\n重開後')

  // 停止鏡像
  await s.page.getByTestId('workspace-switcher').click()
  await expect(s.page.getByTestId('toggle-mirror')).toHaveText('停止鏡像資料夾')
  await s.page.getByTestId('toggle-mirror').click()
  await editor(s.page).click()
  await s.page.keyboard.press('ControlOrMeta+End')
  await s.page.keyboard.type('\n停止後')
  await expect(editor(s.page)).toContainText('停止後')
  await s.page.waitForTimeout(1500)
  expect(read('新名字.md')).toBe('第一行\n第二行\n重開後')
})
