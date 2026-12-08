import { describe, expect, it } from 'vitest'
import { markRanges } from '../src/search-marks'

const marked = (text: string, terms: string[]) => markRanges(text, terms).map(([a, b]) => text.slice(a, b))

describe('markRanges', () => {
  it('重疊的兩字一組合併成一段', () => {
    expect(marked('這週討論了向量資料庫的選型', ['向量', '量資', '資料', '料庫', '選型'])).toEqual(['向量資料庫', '選型'])
  })

  it('不分大小寫，每個出現的地方都標', () => {
    expect(marked('The Quick fox; quick!', ['quick'])).toEqual(['Quick', 'quick'])
  })

  it('相連的合併，沒命中的不標', () => {
    expect(marked('客戶報價單', ['客戶', '報價'])).toEqual(['客戶報價'])
    expect(marked('沒有相關的字', ['報價', ''])).toEqual([])
  })
})
