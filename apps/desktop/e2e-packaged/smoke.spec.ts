import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FuseState, FuseV1Options, getCurrentFuseWire } from '@electron/fuses'
import { chromium, expect, test } from '@playwright/test'

const exe = {
  linux: join(__dirname, '..', 'release', 'linux-unpacked', 'share-doc'),
  darwin: join(__dirname, '..', 'release', 'mac-arm64', 'share-doc.app', 'Contents', 'MacOS', 'share-doc'),
  win32: join(__dirname, '..', 'release', 'win-unpacked', 'share-doc.exe'),
}[process.platform as 'linux' | 'darwin' | 'win32']

test.skip(!exe || !existsSync(exe), '找不到打包後的執行檔，請先執行 pnpm package:dir')

test('Electron Fuses 已生效', async () => {
  const wire = await getCurrentFuseWire(exe!)
  expect(wire[FuseV1Options.RunAsNode]).toBe(FuseState.DISABLE)
  expect(wire[FuseV1Options.EnableNodeOptionsEnvironmentVariable]).toBe(FuseState.DISABLE)
  expect(wire[FuseV1Options.EnableNodeCliInspectArguments]).toBe(FuseState.DISABLE)
  expect(wire[FuseV1Options.OnlyLoadAppFromAsar]).toBe(FuseState.ENABLE)
  expect(wire[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]).toBe(FuseState.ENABLE)
  // 用 ELECTRON_RUN_AS_NODE 不能把它當成 Node 執行
  const r = spawnSync(exe!, ['-e', 'console.log("RUN_AS_NODE_WORKS")'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', SD_USER_DATA: mkdtempSync(join(tmpdir(), 'sd-fuse-')) },
    timeout: 8000,
    encoding: 'utf8',
  })
  expect(`${r.stdout}${r.stderr}`).not.toContain('RUN_AS_NODE_WORKS')
})

test('打包後的 App：原生模組載入、建立筆記、重開後資料還在', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'sd-packaged-'))
  const port = 9300 + Math.floor(Math.random() * 500)
  const start = () => {
    const args = [`--remote-debugging-port=${port}`]
    if (process.platform === 'linux') {
      args.push('--no-sandbox')
      if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) args.push('--ozone-platform=headless', '--ozone-override-screen-size=1280,820')
    }
    return spawn(exe!, args, { env: { ...process.env, SD_USER_DATA: userData }, stdio: 'ignore' })
  }
  const connect = async () => {
    for (let i = 0; i < 60; i++) {
      try {
        const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
        const pages = browser.contexts().flatMap((c) => c.pages())
        if (pages[0]) return { browser, page: pages[0] }
        await browser.close()
      } catch {
        /* 還沒啟動 */
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    throw new Error('連不上打包後的 App')
  }
  const stop = (p: ChildProcess) =>
    new Promise<void>((resolve) => {
      p.once('exit', () => resolve())
      p.kill()
    })

  let proc = start()
  try {
    let { browser, page } = await connect()
    await expect(page.getByTestId('workspace-name')).toHaveText('我的工作區')
    await page.getByTestId('new-note').click()
    await page.getByTestId('note-title').fill('打包測試')
    await page.getByTestId('note-title').press('Enter')
    await page.keyboard.type('打包後也能存檔 ✅')
    await page.waitForTimeout(400)
    // 搜尋走 Rust（原生模組）
    await page.keyboard.press('Control+Shift+F')
    await page.getByTestId('search-input').fill('存檔')
    await expect(page.getByTestId('search-hit')).toHaveCount(1)
    await browser.close()
    await stop(proc)

    proc = start()
    ;({ browser, page } = await connect())
    await expect(page.getByTestId('note-title')).toHaveValue('打包測試')
    await expect(page.locator('[data-testid="markdown-editor"] .cm-content')).toContainText('打包後也能存檔 ✅')

    // 延遲載入的 chunk（pele、Database）要能從 asar 裡載入
    await page.locator('[data-testid="markdown-editor"] .cm-content').click()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.type('\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n尾巴')
    await expect(page.getByTestId('mermaid-preview').locator('svg')).toBeVisible()
    await page.getByTestId('new-database').click()
    await expect(page.getByTestId('database-page')).toBeVisible()
    await browser.close()
  } finally {
    await stop(proc)
    rmSync(userData, { recursive: true, force: true })
  }
})
