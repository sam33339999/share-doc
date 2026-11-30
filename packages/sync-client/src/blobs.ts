// 圖片、GIF 等 blob 的同步：走 Relay 的 HTTP（跟 WebSocket 同一個埠），不經過 CRDT。
// - 連上 Relay 時「雙向補齊」：本地有、Relay 沒有的上傳；Relay 有、本地沒有的下載（離線也看得到）
// - 貼上圖片時立刻上傳（別人收到 [[ ]]／![]() 的同時，大多已經下載得到）
// - 打開筆記時本地沒有的 blob，按需下載
// blob ID 就是內容的 SHA-256：Relay 上傳時會驗證，下載後 Host 存進本地時也會再驗證一次。
import type { SyncConfig } from '@share-doc/host-api'

export interface LocalBlob {
  mime: string
  data: Uint8Array
}

/** Host 本地的 blob 儲存。put 要驗證內容的雜湊等於 id（不符就丟出錯誤）。 */
export interface LocalBlobs {
  list(): string[] | Promise<string[]>
  get(id: string): LocalBlob | null | Promise<LocalBlob | null>
  put(id: string, mime: string, data: Uint8Array): void | Promise<void>
}

/** ws://host:8787/sync → http://host:8787/blob/<room> */
export function blobBaseUrl(config: SyncConfig): string {
  const u = new URL(config.url)
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:'
  u.pathname = `${u.pathname.replace(/\/sync\/?$/, '').replace(/\/+$/, '')}/blob/${encodeURIComponent(config.room)}`
  u.search = ''
  u.hash = ''
  return u.toString()
}

export interface BlobSyncOptions {
  fetch?: typeof fetch
  onError?: (e: unknown) => void
}

export class BlobSync {
  private readonly base: string
  private readonly f: typeof fetch
  private downloads = new Map<string, Promise<LocalBlob | null>>()
  private reconciling: Promise<void> | null = null
  private again = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  /** 確定 Relay 上有的 blob（補齊時列出來的、上傳或下載成功的）。給「同步狀態」用。 */
  private remote = new Set<string>()

  constructor(
    config: SyncConfig,
    private readonly local: LocalBlobs,
    private readonly opts: BlobSyncOptions = {},
  ) {
    this.base = blobBaseUrl(config)
    this.f = opts.fetch ?? ((...a) => fetch(...a))
  }

  async upload(id: string, mime: string, data: Uint8Array): Promise<void> {
    const res = await this.f(`${this.base}/${id}`, { method: 'PUT', headers: { 'Content-Type': mime || 'application/octet-stream' }, body: data as BodyInit })
    if (!res.ok) throw new Error(`上傳 blob 失敗（${res.status}）：${await res.text()}`)
    this.remote.add(id)
  }

  /** 這個 blob 確定已經在 Relay 上（上傳過、下載過，或補齊時看到）。 */
  isRemote(id: string): boolean {
    return this.remote.has(id)
  }

  /** 下載並存進本地；Relay 也沒有就回傳 null。同一個 blob 同時只會下載一次。 */
  download(id: string): Promise<LocalBlob | null> {
    let p = this.downloads.get(id)
    if (!p) {
      p = (async () => {
        const res = await this.f(`${this.base}/${id}`)
        if (res.status === 404) return null
        if (!res.ok) throw new Error(`下載 blob 失敗（${res.status}）`)
        const blob = { mime: res.headers.get('Content-Type') ?? 'application/octet-stream', data: new Uint8Array(await res.arrayBuffer()) }
        await this.local.put(id, blob.mime, blob.data)
        this.remote.add(id)
        return blob
      })().finally(() => this.downloads.delete(id))
      this.downloads.set(id, p)
    }
    return p
  }

  /** 雙向補齊。同時只跑一個；跑的期間又被呼叫，跑完會再跑一次。 */
  reconcile(): Promise<void> {
    if (this.reconciling) {
      this.again = true
      return this.reconciling
    }
    this.reconciling = (async () => {
      do {
        this.again = false
        await this.reconcileOnce()
      } while (this.again && !this.disposed)
    })().finally(() => {
      this.reconciling = null
    })
    return this.reconciling
  }

  private async reconcileOnce() {
    const res = await this.f(this.base)
    if (!res.ok) throw new Error(`列出 blob 失敗（${res.status}）`)
    const remote = new Set((await res.json()) as string[])
    for (const id of remote) this.remote.add(id)
    const mine = new Set(await this.local.list())
    for (const id of mine) {
      if (this.disposed) return
      if (remote.has(id)) continue
      const b = await this.local.get(id)
      if (b) await this.upload(id, b.mime, b.data)
    }
    for (const id of remote) {
      if (this.disposed) return
      if (!mine.has(id)) await this.download(id)
    }
  }

  /** 收到遠端修改時呼叫：等一下再補齊（可能有新的圖片）。 */
  scheduleReconcile(delay = 1500) {
    if (this.disposed) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.reconcile().catch((e) => (this.opts.onError ?? ((x) => console.warn('[blob] 補齊失敗', x)))(e))
    }, delay)
  }

  dispose() {
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

/** 等 promise 最多 ms 毫秒（上傳太慢時不要卡住貼上；之後的補齊會再傳一次）。 */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))])
}
