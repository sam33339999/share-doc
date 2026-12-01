// 測試用：編譯並啟動真的 sd-relay（隨機埠、暫存資料夾）。給 vitest globalSetup 和 E2E 測試用。
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/** 從目前目錄往上找 Cargo workspace 的根目錄（ESM 的 vitest 和 CJS 的 Playwright 都能用）。 */
function repoRoot(): string {
  let dir = process.cwd()
  for (;;) {
    const toml = join(dir, 'Cargo.toml')
    if (existsSync(toml) && readFileSync(toml, 'utf8').includes('[workspace]')) return dir
    const up = dirname(dir)
    if (up === dir) throw new Error('找不到 Cargo workspace（要在 repo 裡執行）')
    dir = up
  }
}

let built: string | null = null

/** 編譯 sd-relay（已經是最新的話很快），回傳執行檔路徑。 */
export function relayBinary(): string {
  if (built) return built
  const root = repoRoot()
  execFileSync('cargo', ['build', '-p', 'sd-relay', '--quiet'], { cwd: root, stdio: 'inherit' })
  built = join(root, 'target', 'debug', process.platform === 'win32' ? 'sd-relay.exe' : 'sd-relay')
  return built
}

export interface RunningRelay {
  /** ws://127.0.0.1:<port>/sync */
  url: string
  data: string
  process: ChildProcess
  stop(): Promise<void>
}

/**
 * 啟動一個 relay。
 * - data：沿用這個資料夾（測試重啟後資料還在）
 * - listen：監聽位址（預設 127.0.0.1:0 隨機埠；重啟時傳 new URL(old.url).host 用同一個埠）
 */
export interface RelayOptions {
  data?: string
  listen?: string
  /** 預設 open（測試方便）；測只限邀請的流程時用 invite。 */
  registration?: 'open' | 'invite'
  /** magic link 的信存到這個資料夾（--mail-dir）。 */
  mailDir?: string
}

export async function startRelay(opts: RelayOptions = {}): Promise<RunningRelay> {
  // 指定埠重啟時，剛關閉的埠在 Windows 上可能暫時綁不上（沒有 SO_REUSEADDR），重試幾次
  for (let attempt = 0; ; attempt++) {
    try {
      return await spawnRelay(opts)
    } catch (e) {
      if (!opts.listen || attempt >= 20 || !/無法監聽|結束了/.test(String(e))) throw e
      await new Promise((r) => setTimeout(r, 250))
    }
  }
}

function spawnRelay(opts: RelayOptions): Promise<RunningRelay> {
  const data = opts.data ?? mkdtempSync(join(tmpdir(), 'sd-relay-'))
  // 測試用開放註冊：每個測試自己註冊帳號（只限邀請的流程另外測）
  const args = ['--listen', opts.listen ?? '127.0.0.1:0', '--data', data, '--registration', opts.registration ?? 'open', ...(opts.mailDir ? ['--mail-dir', opts.mailDir] : [])]
  const proc = spawn(relayBinary(), args, { stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolvePromise, reject) => {
    let out = ''
    const timer = setTimeout(() => reject(new Error(`sd-relay 沒有啟動：${out}`)), 30_000)
    let err = ''
    proc.stderr!.on('data', (chunk: Buffer) => {
      err += chunk.toString()
      process.stderr.write(chunk)
    })
    proc.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`sd-relay 結束了（${code}）：${out}${err}`))
    })
    proc.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString()
      const m = /listening on (ws:\/\/\S+)/.exec(out)
      if (!m) return
      clearTimeout(timer)
      resolvePromise({
        url: m[1]!,
        data,
        process: proc,
        stop: () =>
          new Promise<void>((done) => {
            if (proc.exitCode !== null) return done()
            proc.once('exit', () => done())
            proc.kill()
          }),
      })
    })
  })
}

/** 刪掉 relay 的資料夾（Windows 上檔案可能還被鎖住，刪不掉就算了）。 */
export function removeRelayData(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

let accountSeq = 0

export interface TestAccount {
  email: string
  password: string
  name: string
  token: string
}

/** 在 relay 上註冊一個新帳號（每次都是不同的 email），回傳帳號和 token。 */
export async function signUp(relayUrl: string, name = `測試者${++accountSeq}`): Promise<TestAccount> {
  const base = relayUrl.replace(/^ws/, 'http').replace(/\/sync\/?$/, '')
  const email = `user${Date.now()}-${++accountSeq}-${Math.random().toString(36).slice(2, 8)}@example.com`
  const password = 'password1'
  const res = await fetch(`${base}/api/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password, name }) })
  if (!res.ok) throw new Error(`註冊失敗（${res.status}）：${await res.text()}`)
  const { token } = (await res.json()) as { token: string }
  return { email, password, name, token }
}
