import { describe, expect, it } from 'vitest'
import { rankSwitcher, type SwitcherItem } from '../src/recent'

const items: SwitcherItem[] = [
  { id: 'a', title: '週會紀錄', path: '' },
  { id: 'b', title: '專案規劃', path: '工作' },
  { id: 'c', title: '專案', path: '' },
  { id: 'd', title: 'Project Plan', path: '工作' },
  { id: 'e', title: '讀書筆記', path: '個人 / 2026' },
  { id: 'f', title: '規劃會議的專案', path: '' },
]
const ids = (r: SwitcherItem[]) => r.map((x) => x.id)

describe('快速切換的排序', () => {
  it('沒輸入：最近開過的在前，目前這篇最後，其他照標題', () => {
    const r = ids(rankSwitcher(items, '', ['e', 'a', 'b'], 'e'))
    expect(r.slice(0, 2)).toEqual(['a', 'b'])
    expect(r.at(-1)).toBe('e')
    expect(r).toHaveLength(items.length)
  })

  it('完全相同 > 開頭相同 > 包含', () => {
    expect(ids(rankSwitcher(items, '專案', []))).toEqual(['c', 'b', 'f'])
  })

  it('同分時最近開過的優先', () => {
    expect(ids(rankSwitcher(items, '專案規', [], null))).toEqual(['b'])
    expect(ids(rankSwitcher(items, '規劃', ['f']))).toEqual(['f', 'b'])
  })

  it('英文不分大小寫；依序出現的字也算（pp → Project Plan）', () => {
    expect(ids(rankSwitcher(items, 'PROJECT', []))).toEqual(['d'])
    expect(ids(rankSwitcher(items, 'pjpl', []))).toEqual(['d'])
  })

  it('多個詞：都在標題裡，或分散在標題和路徑', () => {
    expect(ids(rankSwitcher(items, '專案 會議', []))).toEqual(['f'])
    expect(ids(rankSwitcher(items, '2026 筆記', []))).toEqual(['e'])
    expect(ids(rankSwitcher(items, '工作 plan', []))).toEqual(['d'])
  })

  it('不會比對到 ID', () => {
    expect(rankSwitcher(items, 'a', [])).toEqual([items[3]]) // 只有 Project Plan 含 a
  })
})
