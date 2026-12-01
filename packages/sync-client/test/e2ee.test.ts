import { describe, expect, it } from 'vitest'
import type { RelayAccounts } from '../src/accounts'
import { E2eeSession, frameBlob, unframeBlob, type E2eeAccounts, type E2eeCrypto, type E2eeEngine } from '../src/e2ee'

describe('E2eeSession', () => {
  it('同步狀態標上 Relay 和 room：改同步到別的地方時不沿用', async () => {
    let saved: Uint8Array | null = null
    const seen: number[][] = []
    const engine = {
      start: (_room: string, _me: string, _acc: string, state: Uint8Array) => {
        seen.push([...state])
        return 1
      },
      pull: () => new Uint8Array([9]),
      takeState: () => new Uint8Array([1, 2, 3]),
      generations: () => [],
      workspaceKey: () => null,
      refreshKeys: () => 0,
      index: () => '{"hash":"","entries":[]}',
      guestWraps: () => '[]',
    } as unknown as E2eeEngine
    const accounts = {
      account: async () => ({ id: 'u1', email: 'a@x.com', name: 'a', isAdmin: false }),
      call: async () => ({ ok: true, data: { generation: 1, rotate: false, mine: [], holders: [], signers: [] } }),
    } as unknown as RelayAccounts
    const e2eeAccounts = { secret: async () => ({ userId: 'u1', secret: 's' }) } as unknown as E2eeAccounts
    const session = (url: string, room: string) =>
      new E2eeSession({
        config: { url, room },
        accounts,
        e2eeAccounts,
        engine,
        crypto: {} as E2eeCrypto,
        loadState: () => saved,
        saveState: (s) => (saved = s),
      })
    const first = session('ws://relay-a:8787/sync', 'r1')
    expect(await first.start()).toEqual(new Uint8Array([9]))
    first.persist()
    first.dispose()
    for (const [url, room, expected] of [
      ['ws://relay-a:8787/sync', 'r1', [1, 2, 3]],
      ['ws://relay-a:8787/sync', 'r2', []],
      ['ws://relay-b:8787/sync', 'r1', []],
    ] as const) {
      const s = session(url, room)
      await s.start()
      s.dispose()
      expect(seen.at(-1)).toEqual(expected)
    }
  })

  it('blob 加密前把 mime 一起包進去', () => {
    const data = new Uint8Array([1, 2, 3])
    expect(unframeBlob(frameBlob('image/png', data))).toEqual({ mime: 'image/png', data })
    expect(unframeBlob(frameBlob('', data)).mime).toBe('application/octet-stream')
  })
})
