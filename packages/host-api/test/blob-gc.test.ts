import { describe, expect, it } from 'vitest'
import { planBlobGc } from '../src/host'

const DAY = 24 * 60 * 60 * 1000

describe('planBlobGc（規則跟 Rust 的 Workspace::gc_blobs 一樣）', () => {
  it('有人用的清掉記錄；沒人用的先記下，超過寬限期才刪', () => {
    const since = new Map([
      ['revived', 0],
      ['old', 0],
      ['recent', 20 * DAY],
      ['gone', 0],
    ])
    const plan = planBlobGc(['used', 'revived', 'new', 'old', 'recent'], new Set(['used', 'revived']), since, 30 * DAY, 30 * DAY)
    expect(plan).toEqual({
      mark: ['new'],
      unmark: ['revived', 'gone'],
      remove: ['old'],
      used: 2,
      pending: 2,
    })
  })
})
