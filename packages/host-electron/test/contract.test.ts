// 在 Node 26 下跑契約測試：renderer Host → 假的 bridge（直接呼叫 dispatch）→ DesktopBackend → napi → Rust。
// 真正經過 Electron IPC 的路徑由 apps/desktop 的 E2E 測試驗證。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, inject } from 'vitest'
import { runGitHubContract, runHostContract, runSyncContract } from '@share-doc/host-api/contract'
import { DesktopBackend } from '../src/backend'
import { dispatch } from '../src/bridge'
import { createElectronHost } from '../src/renderer'

const dirs: string[] = []
// Windows 不允許刪除還開著的 SQLite 檔案；暫存目錄刪不掉也沒關係。
afterAll(() =>
  dirs.forEach((d) => {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }),
)

const makeHost = async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sd-host-electron-'))
  dirs.push(dir)
  const backend = new DesktopBackend(dir, { githubApi: inject('githubApi') })
  return createElectronHost({
    call: async (m, ...a) => structuredClone(await dispatch(backend, m, structuredClone(a))),
    onUpdate: (cb) => backend.onUpdate(cb),
    onSyncStatus: (cb) => backend.onSyncStatus(cb),
    onAwareness: (cb) => backend.onAwareness(cb),
  })
}

runHostContract('electron（napi）', makeHost)
runSyncContract('electron（napi）', makeHost, () => inject('relayUrl'))
runGitHubContract('electron（napi）', makeHost, () => inject('githubApi'), () => inject('githubToken'))
