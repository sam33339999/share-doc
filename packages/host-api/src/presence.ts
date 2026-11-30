// 共編時的游標和「誰在看這篇」：每篇打開的文件一個 y-protocols 的 Awareness。
//
// 傳輸：Host.sendAwareness / onAwareness → 同步協定的 Awareness 訊息 → Relay 原樣轉播給同一個 room。
// Relay 不解讀 payload，也不保存狀態，所以這裡自己處理：
// - payload 前面加上文件 ID（見 encodePresence），收到時只套用到同一篇文件的 Awareness
// - 新打開文件、重新連上 Relay 時，送出自己的狀態並要求其他人回送（ASK），不用等對方 15 秒一次的重送
// - 斷線時清掉別人的狀態（斷線期間的變化收不到，重新連線後會再問一次）
// - 對方沒有說再見就斷線：y-protocols 30 秒沒有更新會自動移除（對方每 15 秒會重送一次）
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import type * as Y from 'yjs'
import type { Host } from './host'
import type { SyncState } from './types'

/** 顯示在別人畫面上的自己（y-codemirror.next 讀的是 name、color、colorLight）。 */
export interface PresenceUser {
  name: string
  color: string
  colorLight: string
}

/** payload 格式的版本，之後要改格式時用；認不得的版本直接忽略。 */
export const PRESENCE_FORMAT = 1

/** 標記「這次變更來自其他裝置」，不要再送出去。 */
const REMOTE = Symbol('share-doc/presence-remote')

/** 旗標：請收到的人回送自己的狀態。 */
export const ASK = 1

export interface PresenceMessage {
  docId: string
  /** y-protocols 的 awareness update。 */
  update: Uint8Array
  flags: number
}

/** [格式版本][旗標][文件 ID][y-protocols 的 awareness update] */
export function encodePresence({ docId, update, flags }: PresenceMessage): Uint8Array {
  const e = encoding.createEncoder()
  encoding.writeVarUint(e, PRESENCE_FORMAT)
  encoding.writeVarUint(e, flags)
  encoding.writeVarString(e, docId)
  encoding.writeVarUint8Array(e, update)
  return encoding.toUint8Array(e)
}

export function decodePresence(payload: Uint8Array): PresenceMessage | null {
  try {
    const d = decoding.createDecoder(payload)
    if (decoding.readVarUint(d) !== PRESENCE_FORMAT) return null
    const flags = decoding.readVarUint(d)
    const docId = decoding.readVarString(d)
    const update = decoding.readVarUint8Array(d)
    return { docId, update, flags }
  } catch {
    return null
  }
}

interface Entry {
  docId: string
  awareness: Awareness
  refs: number
  /** 下一次送出自己的狀態時帶的旗標。 */
  flags: number
  dispose: () => void
}

export class Presence {
  private entries = new Map<string, Entry>()
  private user: PresenceUser | null = null
  private online = false
  private readonly offHost: () => void

  constructor(private readonly host: Host) {
    const offAwareness = host.onAwareness((payload) => this.receive(payload))
    const offStatus = host.onSyncStatus((s) => this.status(s.state))
    this.offHost = () => {
      offAwareness()
      offStatus()
    }
  }

  /** 設定（或更新）自己的名稱和顏色，所有打開的文件都會更新。 */
  setUser(user: PresenceUser) {
    this.user = user
    for (const e of this.entries.values()) e.awareness.setLocalStateField('user', user)
  }

  /**
   * 取得某篇文件的 Awareness（同一份 Y.Doc 共用一個）；用完要用同一份 doc 呼叫 release。
   * 同一個 docId 換了新的 Y.Doc（DocRegistry 釋放後重新打開）時，舊的 Awareness 直接停掉。
   */
  acquire(docId: string, doc: Y.Doc): Awareness {
    let entry = this.entries.get(docId)
    if (entry && entry.awareness.doc !== doc) {
      entry.dispose()
      entry = undefined
    }
    if (!entry) {
      const awareness = new Awareness(doc)
      const onUpdate = ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        // 只送自己的狀態變化（游標移動、15 秒一次的重送、離開）；
        // 別人的（收到的、逾時被移除的）不用送
        if (origin !== REMOTE && [...added, ...updated, ...removed].includes(awareness.clientID)) this.send(e)
      }
      let disposed = false
      const e: Entry = {
        docId,
        awareness,
        refs: 0,
        flags: 0,
        dispose: () => {
          if (disposed) return
          disposed = true
          doc.off('destroy', e.dispose)
          // 告訴別人我離開了，再停止
          awareness.setLocalState(null)
          awareness.off('update', onUpdate)
          awareness.destroy()
          if (this.entries.get(docId) === e) this.entries.delete(docId)
        },
      }
      // DocRegistry 釋放文件時 Y.Doc 會被 destroy
      doc.on('destroy', e.dispose)
      entry = e
      this.entries.set(docId, entry)
      awareness.on('update', onUpdate)
      this.announce(e, ASK, this.user ? { user: this.user } : {})
    }
    entry.refs++
    return entry.awareness
  }

  release(docId: string, doc: Y.Doc) {
    const entry = this.entries.get(docId)
    if (entry && entry.awareness.doc === doc && --entry.refs <= 0) entry.dispose()
  }

  /** 目前在線的其他人（所有打開的文件合起來，同名的只算一次）。 */
  onlineUsers(): PresenceUser[] {
    const seen = new Map<string, PresenceUser>()
    for (const e of this.entries.values()) for (const { user } of otherUsers(e.awareness)) if (!seen.has(user.name)) seen.set(user.name, user)
    return [...seen.values()]
  }

  /** 換 workspace 時清掉所有文件。 */
  clear() {
    for (const e of [...this.entries.values()]) e.dispose()
  }

  dispose() {
    this.clear()
    this.offHost()
  }

  /**
   * 重新設定自己的狀態再送出：clock 會加一。
   * 對方可能把我們的狀態清掉過（斷線、逾時），同一個 clock 的狀態會被 y-protocols 當成舊的而忽略。
   */
  private announce(e: Entry, flags: number, state = e.awareness.getLocalState()) {
    if (state === null) return
    e.flags = flags
    try {
      e.awareness.setLocalState(state)
    } finally {
      e.flags = 0
    }
  }

  private send(e: Entry) {
    if (!this.online) return
    const { docId, flags, awareness } = e
    this.host.sendAwareness(encodePresence({ docId, flags, update: encodeAwarenessUpdate(awareness, [awareness.clientID]) }))
  }

  private receive(payload: Uint8Array) {
    const p = decodePresence(payload)
    if (!p) return
    const entry = this.entries.get(p.docId)
    if (!entry) return
    try {
      applyAwarenessUpdate(entry.awareness, p.update, REMOTE)
    } catch (e) {
      console.warn('[presence] 無法套用 awareness', e)
      return
    }
    sanitizeRemote(entry.awareness)
    if (p.flags & ASK) this.announce(entry, 0)
  }

  private status(state: SyncState) {
    const was = this.online
    this.online = state === 'online'
    if (this.online && !was) {
      for (const e of this.entries.values()) this.announce(e, ASK)
    } else if (!this.online && was) {
      for (const e of this.entries.values()) {
        const others = [...e.awareness.getStates().keys()].filter((id) => id !== e.awareness.clientID)
        if (others.length) removeAwarenessStates(e.awareness, others, REMOTE)
      }
    }
  }
}

const HEX = /^#[0-9a-f]{6}$/i
const FALLBACK_COLOR = '#64748b'

/**
 * 別人送來的 user 不能直接信任：y-codemirror.next 會把 color 放進 style 屬性，
 * 不是 #rrggbb 的話可能夾帶 CSS（例如 url() 載入外部資源）。名稱限制長度。
 * applyAwarenessUpdate 每次都是新的物件，直接替換掉不影響對方。
 */
function sanitizeRemote(awareness: Awareness) {
  awareness.getStates().forEach((state, clientId) => {
    if (clientId === awareness.clientID) return
    const u = (state as { user?: unknown }).user as Partial<Record<keyof PresenceUser, unknown>> | undefined
    if (u === undefined) return
    const color = typeof u?.color === 'string' && HEX.test(u.color) ? u.color : FALLBACK_COLOR
    const name = typeof u?.name === 'string' ? u.name.slice(0, 40) : '?'
    ;(state as { user: PresenceUser }).user = { name, color, colorLight: `${color}33` }
  })
}

/** 文件裡其他人的狀態（不含自己），依 clientID 排序（每台裝置看到的順序一樣）。 */
export function otherUsers(awareness: Awareness): { clientId: number; user: PresenceUser }[] {
  const out: { clientId: number; user: PresenceUser }[] = []
  awareness.getStates().forEach((state, clientId) => {
    if (clientId === awareness.clientID) return
    const user = (state as { user?: PresenceUser }).user
    if (user && typeof user.name === 'string' && typeof user.color === 'string') out.push({ clientId, user })
  })
  return out.sort((a, b) => a.clientId - b.clientId)
}
