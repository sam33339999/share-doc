import { describe, expect, it } from 'vitest'
import { findAll } from '../src/page-find'

describe('在這一頁裡尋找：findAll', () => {
  it('每一次出現的位置，不分大小寫', () => {
    expect(findAll('Hello hello HELLO', 'hello')).toEqual([0, 6, 12])
    expect(findAll('共編文件，離線也能共編', '共編')).toEqual([0, 9])
  })

  it('不重疊：「aaaa」裡的「aa」是兩筆', () => {
    expect(findAll('aaaa', 'aa')).toEqual([0, 2])
  })

  it('沒打字、找不到：沒有結果', () => {
    expect(findAll('abc', '')).toEqual([])
    expect(findAll('abc', 'x')).toEqual([])
  })

  it('最多回傳 limit 筆', () => {
    expect(findAll('a a a a', 'a', 2)).toEqual([0, 2])
  })

  it('轉小寫後長度會變的字（İ）：改成區分大小寫，位置還是對的', () => {
    const text = 'İstanbul and istanbul'
    expect(text.toLowerCase().length).not.toBe(text.length)
    expect(findAll(text, 'istanbul')).toEqual([13])
  })
})
