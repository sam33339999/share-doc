import type { SyncStatus } from '@share-doc/host-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SyncClient, type SocketLike, type SyncEngine, type SyncReceived } from '../src/index'

class FakeSocket implements SocketLike {
  static all: FakeSocket[] = []
  binaryType = 'blob'
  readyState = 0
  sent: string[] = []
  onopen: ((ev: unknown) => void) | null = null
  onclose: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.all.push(this)
  }
  send(data: Uint8Array) {
    this.sent.push(new TextDecoder().decode(data))
  }
  close() {
    this.readyState = 3
  }
  // 測試用：模擬伺服器
  open() {
    this.readyState = 1
    this.onopen?.({})
  }
  receive(text: string) {
    this.onmessage?.({ data: new TextEncoder().encode(text).buffer })
  }
  drop() {
    this.readyState = 3
    this.onclose?.({})
  }
}

/** 假的 engine：訊息就是文字，方便斷言。 */
const engine: SyncEngine = {
  hello: (room, client) => new TextEncoder().encode(`hello ${room} ${client}`),
  auth: (token) => new TextEncoder().encode(`auth ${token}`),
  manifest: () => new TextEncoder().encode('manifest'),
  encodeUpdate: (docId, u) => new TextEncoder().encode(`update ${docId} ${new TextDecoder().decode(u)}`),
  encodeAwareness: (p) => new TextEncoder().encode(`awareness ${new TextDecoder().decode(p)}`),
  async receive(data): Promise<SyncReceived> {
    const [kind, ...rest] = new TextDecoder().decode(data).split(' ')
    if (kind === 'welcome') return { kind, version: 1 }
    if (kind === 'error') return { kind, code: rest[0]!, message: rest.slice(1).join(' ') }
    if (kind === 'awareness') return { kind, payload: new TextEncoder().encode(rest.join(' ')) }
    // "access <role> doc:role,doc:role"
    if (kind === 'access') return { kind, role: rest[0] === '-' ? '' : (rest[0] ?? ''), docs: (rest[1] ? rest[1].split(',') : []).map((p) => p.split(':') as [string, string]) }
    // "sync reply1,reply2 doc:text"
    const replies = rest[0] ? rest[0].split(',').map((r) => new TextEncoder().encode(r)) : []
    const applied = rest[1] ? [{ docId: rest[1].split(':')[0]!, update: new TextEncoder().encode(rest[1].split(':')[1]) }] : []
    return { kind: 'sync', replies, applied }
  },
}

/** 讓排隊中的 promise（訊息處理）跑完。 */
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

let statuses: SyncStatus['state'][]
let applied: string[]
let awareness: string[]
let token: string | null
function make() {
  statuses = []
  applied = []
  awareness = []
  const c = new SyncClient({
    config: { url: 'ws://relay/sync', room: 'r1' },
    engine,
    client: 'test',
    token: () => token,
    createSocket: (url) => new FakeSocket(url),
    backoff: (n) => 100 * (n + 1),
    onApplied: (doc, u) => applied.push(`${doc}:${new TextDecoder().decode(u)}`),
    onStatus: (s) => statuses.push(s.state),
    onAwareness: (p) => awareness.push(new TextDecoder().decode(p)),
  })
  c.start()
  return c
}

beforeEach(() => {
  token = 'tok'
  FakeSocket.all = []
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => vi.useRealTimers())

describe('SyncClient', () => {
  it('Hello → Welcome → Manifest；之後的回覆送出、套用的 update 轉給 UI', async () => {
    const c = make()
    const s = FakeSocket.all[0]!
    expect(s.url).toBe('ws://relay/sync')
    s.open()
    expect(s.sent).toEqual(['hello r1 test', 'auth tok'])
    // Welcome 之前本地修改不送（Manifest 會補）
    c.pushLocal('n1', new TextEncoder().encode('早'))
    s.receive('welcome')
    await flush()
    expect(s.sent).toEqual(['hello r1 test', 'auth tok', 'manifest'])
    expect(c.current.state).toBe('online')

    s.receive('sync a,b n1:遠端')
    await flush()
    expect(s.sent.slice(3)).toEqual(['a', 'b'])
    expect(applied).toEqual(['n1:遠端'])

    c.pushLocal('n2', new TextEncoder().encode('即時'))
    expect(s.sent.at(-1)).toBe('update n2 即時')
  })

  it('awareness：連線中才送出（離線時丟掉，不排隊）；收到的原樣轉給 UI', async () => {
    const c = make()
    const s = FakeSocket.all[0]!
    s.open()
    c.pushAwareness(new TextEncoder().encode('還沒 Welcome'))
    s.receive('welcome')
    await flush()
    c.pushAwareness(new TextEncoder().encode('游標 3'))
    expect(s.sent).toEqual(['hello r1 test', 'auth tok', 'manifest', 'awareness 游標 3'])

    s.receive('awareness 別人的游標')
    await flush()
    expect(awareness).toEqual(['別人的游標'])
    expect(applied).toEqual([])

    s.drop()
    c.pushAwareness(new TextEncoder().encode('離線'))
    expect(s.sent.at(-1)).toBe('awareness 游標 3')
    c.stop()
  })

  it('斷線後依 backoff 重新連線，連上後重置次數', async () => {
    make()
    FakeSocket.all[0]!.drop()
    expect(statuses).toEqual(['connecting', 'offline'])
    vi.advanceTimersByTime(99)
    expect(FakeSocket.all).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(FakeSocket.all).toHaveLength(2)
    FakeSocket.all[1]!.drop()
    vi.advanceTimersByTime(199)
    expect(FakeSocket.all).toHaveLength(2)
    vi.advanceTimersByTime(1)
    const s = FakeSocket.all[2]!
    s.open()
    s.receive('welcome')
    await flush()
    expect(statuses.at(-1)).toBe('online')
    s.drop()
    vi.advanceTimersByTime(100) // 次數已經重置
    expect(FakeSocket.all).toHaveLength(4)
  })

  it('伺服器拒絕（版本、room）就停止重試；其他錯誤只記錄', async () => {
    const c = make()
    const s = FakeSocket.all[0]!
    s.open()
    s.receive('welcome')
    s.receive('error rejected 壞掉的 update')
    await flush()
    expect(c.current.state).toBe('online')
    s.receive('error version 伺服器支援協定 1–1')
    await flush()
    expect(c.current).toEqual({ state: 'error', code: 'version', message: '伺服器支援協定 1–1' })
    s.drop()
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.all).toHaveLength(1)
  })

  it('登入：沒有 token 就不連線；Access 的角色放進狀態（斷線時保留）；登入失效、不是成員就停止重試', async () => {
    token = null
    const c = make()
    expect(FakeSocket.all).toHaveLength(0)
    expect(c.current).toEqual({ state: 'error', code: 'auth', message: '需要登入這台 Relay' })
    c.stop()

    token = 'tok'
    const d = make()
    const s = FakeSocket.all[0]!
    s.open()
    s.receive('welcome')
    s.receive('access viewer')
    await flush()
    expect(d.current).toMatchObject({ state: 'online', role: 'viewer', guest: false, docs: {}, accessRev: 1 })
    s.receive('access editor')
    await flush()
    expect(d.current).toMatchObject({ role: 'editor', accessRev: 2 })
    // 訪客：沒有工作區角色，只有單篇權限
    s.receive('access - n1:viewer,r1:editor,x:bogus')
    await flush()
    expect(d.current).toMatchObject({ state: 'online', role: undefined, guest: true, docs: { n1: 'viewer', r1: 'editor' }, accessRev: 3 })
    s.receive('access editor')
    await flush()
    s.drop()
    expect(d.current).toMatchObject({ state: 'offline', role: 'editor', accessRev: 4 })

    vi.advanceTimersByTime(100)
    const s2 = FakeSocket.all[1]!
    s2.open()
    s2.receive('error forbidden 你已經不是這個工作區的成員')
    await flush()
    expect(d.current).toEqual({ state: 'error', code: 'forbidden', message: '你已經不是這個工作區的成員' })
    s2.drop()
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.all).toHaveLength(2)
  })

  it('stop() 之後不再重連，狀態是 off', () => {
    const c = make()
    c.stop()
    expect(c.current.state).toBe('off')
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.all).toHaveLength(1)
  })
})

describe('blobBaseUrl', () => {
  it('WebSocket 位址 → 同一台主機的 HTTP blob 位址', async () => {
    const { blobBaseUrl } = await import('../src/blobs')
    expect(blobBaseUrl({ url: 'ws://192.168.1.20:8787/sync', room: 'r1' })).toBe('http://192.168.1.20:8787/blob/r1')
    expect(blobBaseUrl({ url: 'wss://relay.example.com/sync', room: 'a:b' })).toBe('https://relay.example.com/blob/a%3Ab')
    // 放在反向代理的子路徑底下
    expect(blobBaseUrl({ url: 'wss://example.com/share-doc/sync/', room: 'r' })).toBe('https://example.com/share-doc/blob/r')
  })
})
