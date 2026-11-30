import { expect, test } from '@playwright/test'
import { cleanup, launch } from './fixtures'

test('強制結束程式（SIGKILL）後重開，已輸入的內容不會遺失', async () => {
  const first = await launch()
  const editor = first.page.locator('[data-testid="markdown-editor"] .cm-content')
  await editor.click()
  await first.page.keyboard.type('當機前寫的字')
  await expect(editor).toContainText('當機前寫的字')
  // 等 IPC 把最後一筆 update 送進 SQLite
  await first.page.waitForTimeout(300)
  first.app.process().kill('SIGKILL')
  await new Promise((r) => first.app.process().once('exit', r))

  const second = await launch(first.userData)
  try {
    await expect(second.page.locator('[data-testid="markdown-editor"] .cm-content')).toContainText('當機前寫的字')
  } finally {
    await second.app.close()
    cleanup(first.userData)
  }
})
