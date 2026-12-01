// 圖片、GIF 等 blob 的同步：走 Relay 的 HTTP（跟 WebSocket 同一個埠），不經過 CRDT。
// - 連上 Relay 時「雙向補齊」：本地有、Relay 沒有的上傳；Relay 有、本地沒有的下載（離線也看得到）
// - 貼上圖片時立刻上傳（別人收到 [[ ]]／![]() 的同時，大多已經下載得到）
// - 打開筆記時本地沒有的 blob，按需下載
// - 補齊時只下載本地文件還用得到的、不上傳本地確定沒人用的（見 LocalBlobs.referenced / unused），
//   免得清掉的 blob 被兩邊互相傳回來（清理規則見 crates/core/src/gc.rs）
// - 大檔案（超過 CHUNK_SIZE）分段上傳，斷線後從 Relay 已經收到的地方接著傳
// blob ID 就是內容的 SHA-256：Relay 上傳時會驗證，下載後 Host 存進本地時也會再驗證一次。
// E2EE 的工作區（opts.cipher）：上傳前加密（mime 一起包進去），Relay 上的 ID 是用工作區金鑰算出來的（看不出是哪張圖），
// 本地還是用明文的 ID；Relay 不會自己清 blob，由 deleteRemote 刪。
import type { SyncConfig } from '@share-doc/host-api'
import { frameBlob, unframeBlob } from './e2ee'

/** 超過這個大小就分段上傳，每段這麼大（Relay 每段最多收 8MB）。 */
export const CHUNK_SIZE = 4 * 1024 * 1024

export interface LocalBlob {
  mime: string
  data: Uint8Array
}

/** Host 本地的 blob 儲存。put 要驗證內容的雜湊等於 id（不符就丟出錯誤）。 */
export interface LocalBlobs {
  list(): string[] | Promise<string[]>
  get(id: string): LocalBlob | null | Promise<LocalBlob | null>
  put(id: string, mime: string, data: Uint8Array): void | Promise<void>
  /** 本地文件還用得到的 blob：補齊時只下載這些（沒有提供就全部下載）。按需下載不受影響。 */
  referenced?(): string[] | Promise<string[]>
  /** 本地確定沒人用、等著被清掉的 blob：補齊時不上傳（沒有提供就全部上傳）。 */
  unused?(): string[] | Promise<string[]>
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

/** E2EE 工作區的 blob 加解密（Rust 的 SyncEngine）。 */
export interface BlobCipher {
  relayId(plainId: string): string
  seal(plainId: string, data: Uint8Array): Uint8Array
  open(plainId: string, sealed: Uint8Array): Uint8Array
}

export interface BlobSyncOptions {
  /** E2EE 的工作區：加密之後才上傳（連上之後才知道是不是 E2EE，所以是函式；明文時回傳 null）。 */
  cipher?: () => BlobCipher | null
  /**
   * E2EE 的訪客：本地有、文件用得到、但沒有 Relay 上的 ID（自己貼的圖，還沒有成員重新存過）。
   * 交給 Host 走收件匣上傳（見 E2eeSession.guestUpload）。
   */
  uploadUnmapped?: (id: string, blob: LocalBlob) => Promise<void>
  fetch?: typeof fetch
  /** 登入 token（Relay 的 blob API 要登入）。 */
  token?: () => string | null
  onError?: (e: unknown) => void
  /** 分段上傳每段的大小（測試用）。 */
  chunkSize?: number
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
    const raw = opts.fetch ?? ((...a) => fetch(...a))
    // 每個請求都帶上目前的登入 token
    this.f = (input, init = {}) => {
      const token = opts.token?.()
      if (!token) return raw(input, init)
      const headers = new Headers(init.headers)
      headers.set('Authorization', `Bearer ${token}`)
      return raw(input, { ...init, headers })
    }
  }

  private uploads = new Map<string, Promise<void>>()

  /** 上傳；大檔案分段傳（可以續傳）。同一個 blob 同時只會傳一次。 */
  upload(id: string, mime: string, data: Uint8Array): Promise<void> {
    let p = this.uploads.get(id)
    if (!p) {
      const chunk = this.opts.chunkSize ?? CHUNK_SIZE
      const c = this.opts.cipher?.()
      const [rid, rmime, body] = c ? [c.relayId(id), 'application/octet-stream', c.seal(id, frameBlob(mime, data))] : [id, mime, data]
      p = (body.byteLength > chunk ? this.uploadChunked(rid, rmime, body, chunk) : this.uploadWhole(rid, rmime, body))
        .then(() => void this.remote.add(id))
        .finally(() => this.uploads.delete(id))
      this.uploads.set(id, p)
    }
    return p
  }

  /** 直接上傳已經加密好的內容（E2EE 訪客上傳的圖片：ID 是密文的雜湊）。 */
  async uploadRaw(relayId: string, data: Uint8Array) {
    await this.uploadWhole(relayId, 'application/octet-stream', data)
  }

  /** 直接下載 Relay 上的內容（不解密）；沒有就回傳 null。 */
  async downloadRaw(relayId: string): Promise<Uint8Array | null> {
    const res = await this.f(`${this.base}/${relayId}`)
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`下載 blob 失敗（${res.status}）`)
    return new Uint8Array(await res.arrayBuffer())
  }

  async deleteRaw(relayId: string) {
    const res = await this.f(`${this.base}/${relayId}`, { method: 'DELETE' })
    if (!res.ok && res.status !== 404) throw new Error(`刪除 Relay 上的 blob 失敗（${res.status}）`)
  }

  /** Relay 上的 ID（E2EE 的工作區跟本地的不一樣）。 */
  private rid(id: string) {
    const c = this.opts.cipher?.()
    return c ? c.relayId(id) : id
  }

  private async uploadWhole(id: string, mime: string, data: Uint8Array) {
    const res = await this.f(`${this.base}/${id}`, { method: 'PUT', headers: { 'Content-Type': mime || 'application/octet-stream' }, body: data as BodyInit })
    if (!res.ok) throw new Error(`上傳 blob 失敗（${res.status}）：${await res.text()}`)
  }

  /**
   * 分段上傳：先問 Relay 已經收到多少，從那裡接著傳。409 = offset 對不上或別人正在傳同一個：照回傳的 offset 稍後再試。
   * 舊版的 Relay 沒有分段上傳（404 / 405）：改成一次傳完。
   */
  private async uploadChunked(id: string, mime: string, data: Uint8Array, chunk: number) {
    const url = `${this.base}/${id}/upload`
    const parse = async (res: Response) => (await res.json()) as { offset: number; done: boolean }
    const first = await this.f(url)
    if (first.status === 404 || first.status === 405) return this.uploadWhole(id, mime, data)
    if (!first.ok) throw new Error(`上傳 blob 失敗（${first.status}）：${await first.text()}`)
    let { offset, done } = await parse(first)
    let conflicts = 0
    while (!done) {
      if (this.disposed) throw new Error('上傳已取消')
      if (offset > data.byteLength) offset = 0 // 不該發生：Relay 收到的比檔案還多，從頭來
      const body = data.subarray(offset, Math.min(offset + chunk, data.byteLength))
      const res = await this.f(`${url}?offset=${offset}&size=${data.byteLength}`, {
        method: 'PUT',
        headers: { 'Content-Type': mime || 'application/octet-stream' },
        body: body as BodyInit,
      })
      if (res.status === 409) {
        if (++conflicts > 20) throw new Error('上傳 blob 失敗：一直跟其他上傳衝突')
        ;({ offset, done } = await parse(res))
        await new Promise((r) => setTimeout(r, 200 * Math.min(conflicts, 5)))
        continue
      }
      if (!res.ok) throw new Error(`上傳 blob 失敗（${res.status}）：${await res.text()}`)
      ;({ offset, done } = await parse(res))
      conflicts = 0
    }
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
        const res = await this.f(`${this.base}/${this.rid(id)}`)
        if (res.status === 404) return null
        if (!res.ok) throw new Error(`下載 blob 失敗（${res.status}）`)
        const bytes = new Uint8Array(await res.arrayBuffer())
        const c = this.opts.cipher?.()
        const blob = c ? unframeBlob(c.open(id, bytes)) : { mime: res.headers.get('Content-Type') ?? 'application/octet-stream', data: bytes }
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
    const listed = new Set((await res.json()) as string[])
    const mine = new Set(await this.local.list())
    const unused = new Set((await this.local.unused?.()) ?? [])
    const wanted = this.local.referenced ? new Set(await this.local.referenced()) : null
    // 以本地（明文）的 ID 表示 Relay 上有哪些。E2EE：Relay 的 ID 認不出是哪張，只能從本地有的和文件用到的去對
    let remote: Set<string>
    const unmapped = new Set<string>()
    if (this.opts.cipher?.()) {
      remote = new Set(
        [...mine, ...(wanted ?? [])].filter((id) => {
          try {
            return listed.has(this.rid(id))
          } catch {
            unmapped.add(id) // 訪客：沒有這張圖的 Relay ID
            return false
          }
        }),
      )
    } else remote = listed
    for (const id of remote) this.remote.add(id)
    let failed: unknown = null
    for (const id of mine) {
      if (this.disposed) return
      if (remote.has(id) || unused.has(id)) continue
      if (unmapped.has(id)) {
        // 訪客自己貼的圖：文件用得到的才走收件匣上傳
        const b = this.opts.uploadUnmapped && (!wanted || wanted.has(id)) ? await this.local.get(id) : null
        if (b) await this.opts.uploadUnmapped!(id, b).catch((e) => (failed ??= e))
        continue
      }
      const b = await this.local.get(id)
      // 一個傳失敗（例如太大）不要擋住其他的
      if (b) await this.upload(id, b.mime, b.data).catch((e) => (failed ??= e))
    }
    for (const id of remote) {
      if (this.disposed) return
      if (!mine.has(id) && (!wanted || wanted.has(id))) await this.download(id).catch((e) => (failed ??= e))
    }
    void unmapped
    if (failed) throw failed
  }

  /** 刪掉 Relay 上的 blob（只有 E2EE 的工作區：Relay 看不到誰在用，由本地清理沒人用的 blob 時一起刪）。 */
  async deleteRemote(ids: string[]) {
    if (!this.opts.cipher?.()) return
    for (const id of ids) {
      const res = await this.f(`${this.base}/${this.rid(id)}`, { method: 'DELETE' })
      if (!res.ok && res.status !== 404) throw new Error(`刪除 Relay 上的 blob 失敗（${res.status}）`)
      this.remote.delete(id)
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
