import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_RELAY_URL, forgetRelay, getRelayHistory, lastRelay, rememberRelay } from '../src/relay-history'

beforeEach(() => {
  const m = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  })
})

describe('用過的 Relay', () => {
  it('沒用過：清單是空的，預設填本機', () => {
    expect(getRelayHistory()).toEqual([])
    expect(lastRelay()).toBe(DEFAULT_RELAY_URL)
  })

  it('最近用的在最前面，不重複，去掉前後空白', () => {
    rememberRelay('ws://a/sync')
    rememberRelay(' ws://b/sync ')
    rememberRelay('ws://a/sync')
    expect(getRelayHistory()).toEqual(['ws://a/sync', 'ws://b/sync'])
    expect(lastRelay()).toBe('ws://a/sync')
  })

  it('最多記 10 個', () => {
    for (let i = 0; i < 12; i++) rememberRelay(`ws://r${i}/sync`)
    const list = getRelayHistory()
    expect(list).toHaveLength(10)
    expect(list[0]).toBe('ws://r11/sync')
  })

  it('可以移除', () => {
    rememberRelay('ws://a/sync')
    rememberRelay('ws://b/sync')
    forgetRelay('ws://b/sync')
    expect(getRelayHistory()).toEqual(['ws://a/sync'])
  })

  it('舊版只記一個位址：併進清單', () => {
    localStorage.setItem('sd:last-relay-url', 'ws://old/sync')
    expect(getRelayHistory()).toEqual(['ws://old/sync'])
    rememberRelay('ws://new/sync')
    expect(getRelayHistory()).toEqual(['ws://new/sync', 'ws://old/sync'])
    expect(localStorage.getItem('sd:last-relay-url')).toBeNull()
  })

  it('壞掉的資料當作沒有', () => {
    localStorage.setItem('sd:relay-history', '{not json')
    expect(getRelayHistory()).toEqual([])
    localStorage.setItem('sd:relay-history', JSON.stringify(['ws://a/sync', 3, '']))
    expect(getRelayHistory()).toEqual(['ws://a/sync'])
  })
})
