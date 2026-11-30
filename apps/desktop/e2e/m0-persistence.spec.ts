import { expect, test } from '@playwright/test'
import { cleanup, launch } from './fixtures'

test('打開筆記、編輯、關閉後重開，內容還在', async () => {
  const first = await launch()
  try {
    await expect(first.page.getByTestId('workspace-name')).toHaveText('我的工作區')
    const editor = first.page.locator('[data-testid="markdown-editor"] .cm-content')
    await editor.click()
    await first.page.keyboard.type('# 第一篇筆記\n\n中文內容與 English 👋')
    await expect(editor).toContainText('中文內容與 English')
  } finally {
    await first.app.close()
  }

  const second = await launch(first.userData)
  try {
    const editor = second.page.locator('[data-testid="markdown-editor"] .cm-content')
    await expect(editor).toContainText('# 第一篇筆記')
    await expect(editor).toContainText('中文內容與 English 👋')
  } finally {
    await second.app.close()
    cleanup(first.userData)
  }
})

test('renderer 拿不到 Node 和 Electron 的 API，只有 sdBridge', async () => {
  const { app, page, userData } = await launch()
  try {
    const globals = await page.evaluate(() => ({
      require: typeof (globalThis as Record<string, unknown>).require,
      process: typeof (globalThis as Record<string, unknown>).process,
      bridge: typeof (globalThis as Record<string, unknown>).sdBridge,
      bridgeKeys: Object.keys((globalThis as unknown as { sdBridge: object }).sdBridge).sort(),
    }))
    expect(globals).toEqual({ require: 'undefined', process: 'undefined', bridge: 'object', bridgeKeys: ['call', 'onUpdate'] })

    // 白名單以外的方法會被 main 拒絕
    const err = await page.evaluate(async () => {
      try {
        await (globalThis as unknown as { sdBridge: { call: (m: string) => Promise<unknown> } }).sdBridge.call('rm -rf')
        return 'no error'
      } catch (e) {
        return String(e)
      }
    })
    expect(err).toContain('不允許的方法')
  } finally {
    await app.close()
    cleanup(userData)
  }
})
