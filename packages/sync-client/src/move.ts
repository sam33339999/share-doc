// 整個工作區搬到另一台 Relay：從原本的 Relay 下載備份（內容、圖片、成員、E2EE 的金鑰資訊），匯入新的 Relay。
// 新的 Relay 上要先登入。E2EE 的工作區：新的 Relay 上這個帳號還沒有金鑰的話，先帶過去同一把（公鑰和用恢復碼加密的備份），
// 這樣包給這把公鑰的工作區金鑰在新的 Relay 上也能用。
import { relayOrigin, type SyncConfig } from '@share-doc/host-api'
import type { RelayAccounts } from './accounts'
import { SyncError } from './errors'

function fail<T>(r: { ok: true; data: T } | { ok: false; code: string; message: string }): T {
  if (!r.ok) throw new SyncError(r.code, r.message)
  return r.data
}

interface MyKeys {
  keys: { public: string; label: string; current: boolean }[]
  backup: string | null
}

export interface MoveResult {
  room: string
  /** 新的 Relay 上沒有帳號、沒有帶過去的成員和訪客（email）。 */
  skipped: string[]
}

export async function moveToRelay(accounts: RelayAccounts, from: SyncConfig, to: string, room = from.room): Promise<MoveResult> {
  if (relayOrigin(from.url) === relayOrigin(to) && room === from.room) throw new SyncError('same-relay', '已經在這台 Relay 上了')
  if (!(await accounts.account(to))) throw new SyncError('auth', '請先登入新的 Relay')
  const src = encodeURIComponent(from.room)
  const keys = fail(await accounts.call<{ generation: number }>(from.url, 'GET', `/api/rooms/${src}/e2ee`))
  if (keys.generation > 0) {
    // 密文和簽章綁定了 room ID，換了 ID 就解不開
    if (room !== from.room) throw new SyncError('e2ee-room-id', '端對端加密的工作區搬家時不能換 ID')
    const old = fail(await accounts.call<MyKeys>(from.url, 'GET', '/api/keys'))
    const mine = old.keys.find((k) => k.label === 'account' && k.current)
    if (mine && old.backup) {
      const there = fail(await accounts.call<MyKeys>(to, 'GET', '/api/keys'))
      const cur = there.keys.find((k) => k.label === 'account' && k.current)
      if (!cur) fail(await accounts.call(to, 'PUT', '/api/keys', { public: mine.public, backup: old.backup }))
      else if (cur.public !== mine.public) {
        throw new SyncError('e2ee-key-conflict', '新的 Relay 上這個帳號已經有另一把金鑰，搬過去之後打不開加密的內容')
      }
    }
  }
  const backup = fail(await accounts.bytes(from.url, `/api/rooms/${src}/backup`))
  const r = fail(await accounts.call<{ room: string; skipped: string[] }>(to, 'POST', `/api/rooms/import?room=${encodeURIComponent(room)}`, backup))
  return { room: r.room, skipped: r.skipped }
}
