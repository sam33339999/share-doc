// BlobSync 對真的 sd-relay：分段上傳、續傳、補齊時只傳該傳的。
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BlobSync, blobBaseUrl, type LocalBlob, type LocalBlobs } from '../src/blobs'
import { removeRelayData, signUp, startRelay, type RunningRelay, type TestAccount } from '../testing/relay'

let relay: RunningRelay
let account: TestAccount
beforeAll(async () => {
  relay = await startRelay()
  account = await signUp(relay.url)
}, 120_000)

/** Relay 的 blob API 要登入。 */
const opts = <T extends object>(o?: T) => ({ token: () => account.token, ...o })
const authFetch = (input: string, init: RequestInit = {}) => fetch(input, { ...init, headers: { ...init.headers, Authorization: `Bearer ${account.token}` } })
afterAll(async () => {
  await relay.stop()
  removeRelayData(relay.data)
})

const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex')
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251)
let rooms = 0
const config = () => ({ url: relay.url, room: `blobs-${Date.now()}-${rooms++}` })

class MemBlobs implements LocalBlobs {
  m = new Map<string, LocalBlob>()
  referencedIds: string[] | undefined
  unusedIds: string[] = []
  add(data: Uint8Array, mime = 'application/octet-stream') {
    const id = sha(data)
    this.m.set(id, { mime, data })
    return id
  }
  list = () => [...this.m.keys()]
  get = (id: string) => this.m.get(id) ?? null
  put = (id: string, mime: string, data: Uint8Array) => {
    if (sha(data) !== id) throw new Error('hash')
    this.m.set(id, { mime, data })
  }
  referenced = () => this.referencedIds ?? this.list()
  unused = () => this.unusedIds
}

/** 記錄每個請求的 fetch。 */
function recording() {
  const calls: { method: string; url: string; size: number }[] = []
  const f: typeof fetch = async (input, init) => {
    const body = init?.body as Uint8Array | undefined
    calls.push({ method: init?.method ?? 'GET', url: String(input), size: body?.byteLength ?? 0 })
    return fetch(input, init)
  }
  return { calls, f }
}

describe('BlobSync', () => {
  it('大檔案分段上傳，下載回來內容一樣', async () => {
    const c = config()
    const local = new MemBlobs()
    const data = bytes(250_000, 1)
    const id = local.add(data, 'application/pdf')
    const { calls, f } = recording()
    const a = new BlobSync(c, local, opts({ fetch: f, chunkSize: 100_000 }))
    await a.upload(id, 'application/pdf', data)
    const puts = calls.filter((x) => x.method === 'PUT')
    expect(puts.map((x) => x.size)).toEqual([100_000, 100_000, 50_000])
    expect(puts.every((x) => x.url.includes('/upload?offset='))).toBe(true)
    expect(a.isRemote(id)).toBe(true)

    const other = new MemBlobs()
    const b = new BlobSync(c, other, opts())
    const got = await b.download(id)
    expect(got?.mime).toBe('application/pdf')
    expect(got?.data).toEqual(data)
  })

  it('斷線後從 Relay 已經收到的地方接著傳', async () => {
    const c = config()
    const data = bytes(300_000, 2)
    const id = sha(data)
    // 第一次：傳完第一段就斷線
    let n = 0
    const flaky: typeof fetch = async (input, init) => {
      if (init?.method === 'PUT' && n++ === 1) throw new TypeError('network error')
      return fetch(input, init)
    }
    const a = new BlobSync(c, new MemBlobs(), opts({ fetch: flaky, chunkSize: 100_000 }))
    await expect(a.upload(id, 'video/mp4', data)).rejects.toThrow(/network/)
    const status = await (await authFetch(`${blobBaseUrl(c)}/${id}/upload`)).json()
    expect(status).toEqual({ offset: 100_000, done: false })

    // 重新連線：只傳剩下的
    const { calls, f } = recording()
    const b = new BlobSync(c, new MemBlobs(), opts({ fetch: f, chunkSize: 100_000 }))
    await b.upload(id, 'video/mp4', data)
    expect(calls.filter((x) => x.method === 'PUT').map((x) => new URL(x.url).searchParams.get('offset'))).toEqual(['100000', '200000'])
    const res = await authFetch(`${blobBaseUrl(c)}/${id}`)
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(data)
  })

  it('舊版 Relay 沒有分段上傳：改成一次傳完', async () => {
    const c = config()
    const data = bytes(150_000, 3)
    const id = sha(data)
    const old: typeof fetch = async (input, init) => (String(input).includes('/upload') ? new Response('', { status: 404 }) : fetch(input, init))
    await new BlobSync(c, new MemBlobs(), opts({ fetch: old, chunkSize: 100_000 })).upload(id, 'image/png', data)
    expect((await authFetch(`${blobBaseUrl(c)}/${id}`)).status).toBe(200)
  })

  it('補齊：不上傳本地確定沒人用的、只下載本地還用得到的', async () => {
    const c = config()
    const a = new MemBlobs()
    const used = a.add(bytes(10, 4))
    const unused = a.add(bytes(10, 5))
    a.unusedIds = [unused]
    await new BlobSync(c, a, opts()).reconcile()
    const listed = async () => ((await (await authFetch(blobBaseUrl(c))).json()) as string[]).sort()
    expect(await listed()).toEqual([used])

    // Relay 上多一個 B 已經不用的
    const extra = bytes(10, 6)
    await new BlobSync(c, new MemBlobs(), opts()).upload(sha(extra), 'image/png', extra)
    const b = new MemBlobs()
    b.referencedIds = [used]
    await new BlobSync(c, b, opts()).reconcile()
    expect(b.list()).toEqual([used])
    // 按需下載不受影響
    expect((await new BlobSync(c, b, opts()).download(sha(extra)))?.data).toEqual(extra)
  }, 20_000) // 跟真的 Relay 來回好幾次，Windows 的 CI 比較慢
})
