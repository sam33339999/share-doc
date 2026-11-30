import { expect, test } from '@playwright/test'
import { cleanup, launch } from './fixtures'
import { createNote, editor, settle, treeItem } from './helpers'

test('強制結束程式（SIGKILL）後重開，已輸入的內容不會遺失', async () => {
  const first = await launch()
  await createNote(first.page, '當機測試', '當機前寫的字')
  await expect(editor(first.page)).toContainText('當機前寫的字')
  await settle(first.page)
  first.app.process().kill('SIGKILL')
  await new Promise((r) => first.app.process().once('exit', r))

  const second = await launch(first.userData)
  try {
    // 「上次開啟的筆記」存在 localStorage（延遲寫入），SIGKILL 後可能遺失；資料本身存在 SQLite，不會遺失。
    await treeItem(second.page, '當機測試').click()
    await expect(editor(second.page)).toContainText('當機前寫的字')
  } finally {
    await second.app.close()
    cleanup(first.userData)
  }
})
