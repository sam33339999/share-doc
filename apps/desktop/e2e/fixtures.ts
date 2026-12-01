import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'

export const MAIN = join(__dirname, '..', 'out', 'main', 'index.js')

/** Linux 上沒有顯示器時（CI、SSH）改用 headless 的 Ozone 後端。 */
function extraArgs() {
  if (process.platform !== 'linux') return []
  const args = ['--no-sandbox']
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    // headless 預設螢幕只有 1×1，要指定大小，否則所有元素都在可視範圍外。
    args.push('--ozone-platform=headless', '--ozone-override-screen-size=1280,820')
  }
  return args
}

export interface Launched {
  app: ElectronApplication
  page: Page
  userData: string
}

export async function launch(userData?: string, env: Record<string, string> = {}): Promise<Launched> {
  const dir = userData ?? mkdtempSync(join(tmpdir(), 'sd-e2e-'))
  const app = await electron.launch({
    args: [MAIN, ...extraArgs()],
    env: { ...process.env, SD_USER_DATA: dir, NODE_ENV: 'production', ...env },
  })
  const page = await app.firstWindow()
  // 等 App 載入完（打開工作區）才回傳：CI 的 Windows 冷啟動有時超過斷言預設的 5 秒
  await page.locator('[data-region="app"]').waitFor({ timeout: 30_000 })
  return { app, page, userData: dir }
}

export function cleanup(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  } catch {
    /* Windows 上程式剛關閉時檔案可能還被鎖住；暫存目錄刪不掉也沒關係 */
  }
}
