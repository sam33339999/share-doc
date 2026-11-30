import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import type { Host } from '../src/host'
import { ASK, decodePresence, encodePresence, otherUsers, Presence, type PresenceUser } from '../src/presence'
import type { SyncStatus } from '../src/types'

/** 假的 Relay：把 awareness 轉播給同一個 room 的其他裝置（跟 sd-relay 一樣不解讀內容）。 */
class FakeRelay {
  devices = new Set<Device>()
  broadcast(from: Device, payload: Uint8Array) {
    for (const d of this.devices) if (d !== from && d.online) d.deliver(payload)
  }
}

class Device {
  online = false
  sent: Uint8Array[] = []
  private awarenessCbs = new Set<(p: Uint8Array) => void>()
  private statusCbs = new Set<(s: SyncStatus) => void>()
  readonly presence: Presence

  constructor(private relay: FakeRelay) {
    relay.devices.add(this)
    const host = {
      sendAwareness: (p: Uint8Array) => {
        if (!this.online) return
        this.sent.push(p)
        relay.broadcast(this, p)
      },
      onAwareness: (cb: (p: Uint8Array) => void) => {
        this.awarenessCbs.add(cb)
        return () => this.awarenessCbs.delete(cb)
      },
      onSyncStatus: (cb: (s: SyncStatus) => void) => {
        this.statusCbs.add(cb)
        cb({ state: this.online ? 'online' : 'off' })
        return () => this.statusCbs.delete(cb)
      },
    } as unknown as Host
    this.presence = new Presence(host)
  }

  deliver(p: Uint8Array) {
    for (const cb of this.awarenessCbs) cb(p)
  }

  setOnline(online: boolean) {
    this.online = online
    for (const cb of this.statusCbs) cb({ state: online ? 'online' : 'offline' })
  }
}

const user = (name: string, color = '#e11d48'): PresenceUser => ({ name, color, colorLight: `${color}33` })
const names = (aw: ReturnType<Presence['acquire']>) => otherUsers(aw).map((u) => u.user.name)

let cleanup: (() => void)[] = []
afterEach(() => {
  cleanup.forEach((f) => f())
  cleanup = []
})

function device(relay: FakeRelay, name: string, online = true) {
  const d = new Device(relay)
  d.presence.setUser(user(name))
  if (online) d.setOnline(true)
  cleanup.push(() => d.presence.dispose())
  return d
}

describe('presence payload', () => {
  it('編碼再解碼：文件 ID、旗標、update 不變；認不得的格式回傳 null', () => {
    const update = new Uint8Array([1, 2, 3])
    expect(decodePresence(encodePresence({ docId: '筆記-1', update, flags: ASK }))).toEqual({ docId: '筆記-1', update, flags: ASK })
    expect(decodePresence(new Uint8Array([99, 0]))).toBeNull()
    expect(decodePresence(new Uint8Array([]))).toBeNull()
  })
})

describe('Presence', () => {
  it('同一篇文件：後打開的人馬上看到先打開的人（不用等 15 秒的重送），游標也會傳過去', () => {
    const relay = new FakeRelay()
    const a = device(relay, '小明')
    const b = device(relay, '小華')
    const docA = new Y.Doc()
    const docB = new Y.Doc()
    docA.getText('body').insert(0, 'hello')
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA))

    const awA = a.presence.acquire('n1', docA)
    expect(names(awA)).toEqual([])
    const awB = b.presence.acquire('n1', docB)
    expect(names(awB)).toEqual(['小明'])
    expect(names(awA)).toEqual(['小華'])

    // 游標（y-codemirror.next 寫的就是 cursor 欄位）
    const pos = Y.createRelativePositionFromTypeIndex(docA.getText('body'), 3)
    awA.setLocalStateField('cursor', { anchor: pos, head: pos })
    const cursor = (awB.getStates().get(awA.clientID) as { cursor: { head: unknown } }).cursor
    expect(Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(cursor.head), docB)?.index).toBe(3)
  })

  it('不同文件互不影響：在別篇的人不會出現', () => {
    const relay = new FakeRelay()
    const a = device(relay, '小明')
    const b = device(relay, '小華')
    const awA = a.presence.acquire('n1', new Y.Doc())
    const awB = b.presence.acquire('n2', new Y.Doc())
    expect(names(awA)).toEqual([])
    expect(names(awB)).toEqual([])
  })

  it('關掉文件時通知別人；改名稱時所有打開的文件都更新', () => {
    const relay = new FakeRelay()
    const a = device(relay, '小明')
    const b = device(relay, '小華')
    const docA = new Y.Doc()
    const docB = new Y.Doc()
    const awB = b.presence.acquire('n1', docB)
    a.presence.acquire('n1', docA)
    a.presence.acquire('n1', docA) // 兩個元件共用
    expect(names(awB)).toEqual(['小明'])

    a.presence.setUser(user('小明（筆電）'))
    expect(names(awB)).toEqual(['小明（筆電）'])

    a.presence.release('n1', docA)
    expect(names(awB)).toEqual(['小明（筆電）'])
    a.presence.release('n1', docA)
    expect(names(awB)).toEqual([])
  })

  it('DocRegistry 把 Y.Doc destroy 掉時也算離開；舊 doc 的 release 不影響重新打開的', () => {
    const relay = new FakeRelay()
    const a = device(relay, '小明')
    const b = device(relay, '小華')
    const awB = b.presence.acquire('n1', new Y.Doc())
    const old = new Y.Doc()
    a.presence.acquire('n1', old)
    expect(names(awB)).toEqual(['小明'])
    old.destroy()
    expect(names(awB)).toEqual([])

    const fresh = new Y.Doc()
    const aw = a.presence.acquire('n1', fresh)
    a.presence.release('n1', old)
    expect(aw.getLocalState()).not.toBeNull()
    expect(names(awB)).toEqual(['小明'])
  })

  it('離線時不送；斷線清掉別人，重新連線後雙方再看到彼此', () => {
    const relay = new FakeRelay()
    const a = device(relay, '小明')
    const b = device(relay, '小華', false)
    const awA = a.presence.acquire('n1', new Y.Doc())
    const awB = b.presence.acquire('n1', new Y.Doc())
    expect(b.sent).toEqual([])
    expect(names(awA)).toEqual([])

    b.setOnline(true)
    expect(names(awA)).toEqual(['小華'])
    expect(names(awB)).toEqual(['小明'])

    b.setOnline(false)
    expect(names(awB)).toEqual([])
    b.setOnline(true)
    expect(names(awB)).toEqual(['小明'])
  })

  it('別人送來的顏色不是 #rrggbb 就換掉（會被放進 style 屬性）；名稱限制長度', () => {
    const relay = new FakeRelay()
    const a = device(relay, '小明')
    const b = device(relay, '小華')
    const awB = b.presence.acquire('n1', new Y.Doc())
    a.presence.setUser({ name: 'x'.repeat(100), color: 'red; background-image: url(https://evil.example/t.png)', colorLight: 'url(x)' })
    a.presence.acquire('n1', new Y.Doc())
    const [other] = otherUsers(awB)
    expect(other!.user).toEqual({ name: 'x'.repeat(40), color: '#64748b', colorLight: '#64748b33' })
  })

  it('別人的變化不會再轉送出去（不會無限迴圈）；只有 ASK 才回送', () => {
    const relay = new FakeRelay()
    const a = device(relay, '小明')
    const b = device(relay, '小華')
    const awA = a.presence.acquire('n1', new Y.Doc())
    b.presence.acquire('n1', new Y.Doc())
    const before = { a: a.sent.length, b: b.sent.length }
    awA.setLocalStateField('cursor', null)
    expect(a.sent.length).toBe(before.a + 1)
    expect(b.sent.length).toBe(before.b)
    expect(decodePresence(a.sent.at(-1)!)?.flags).toBe(0)
  })
})
