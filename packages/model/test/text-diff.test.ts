import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { applyTextEdits, diffLines, diffStats, setTextTo, textEdits } from '../src/text-diff'

describe('diffLines', () => {
  it('標出新增、刪除、相同的行', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nc\nd')).toEqual([
      { type: 'same', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'x' },
      { type: 'same', text: 'c' },
      { type: 'add', text: 'd' },
    ])
    expect(diffStats(diffLines('a\nb\nc', 'a\nx\nc\nd'))).toEqual({ added: 2, removed: 1 })
    expect(diffLines('', '')).toEqual([])
    expect(diffLines('', '新的')).toEqual([{ type: 'add', text: '新的' }])
  })

  it('找最短的差異（移動一行 = 刪一行加一行）', () => {
    const d = diffLines('1\n2\n3\n4\n5', '2\n3\n4\n5\n1')
    expect(diffStats(d)).toEqual({ added: 1, removed: 1 })
  })
})

describe('textEdits', () => {
  const cases: [string, string][] = [
    ['', ''],
    ['', 'abc'],
    ['abc', ''],
    ['a\nb\nc', 'a\nx\nc'],
    ['a\nb', 'a\nb\n'],
    ['a\nb\n', 'a\nb'],
    ['a\nb', 'a'],
    ['a', 'a\nb'],
    ['a\nb\nc', 'c'],
    ['# 標題\n\n內容 👋\n- 1\n- 2', '# 新標題\n\n內容 👋\n- 2\n- 3\n'],
    ['x\n\n\ny', 'x\ny\n\n'],
  ]
  it.each(cases)('%j → %j', (before, after) => {
    expect(applyTextEdits(before, textEdits(before, after))).toBe(after)
  })

  it('隨機的文字也對', () => {
    let seed = 7
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
    const gen = () => Array.from({ length: rand(12) }, () => ['a', 'b', 'c', '', '中'][rand(5)]).join('\n') + (rand(2) ? '\n' : '')
    for (let i = 0; i < 300; i++) {
      const a = gen()
      const b = gen()
      expect(applyTextEdits(a, textEdits(a, b))).toBe(b)
    }
  })

  it('只改有差的行', () => {
    expect(textEdits('a\nb\nc\n', 'a\nB\nc\n')).toEqual([{ from: 2, to: 4, insert: 'B\n' }])
  })
})

describe('setTextTo', () => {
  it('一個 transaction 改成目標，沒改到的地方保留（別人同時打的字不會不見）', () => {
    const a = new Y.Doc()
    const b = new Y.Doc()
    a.getText('body').insert(0, '第一段\n第二段\n第三段')
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    let txns = 0
    a.on('afterTransaction', () => txns++)
    setTextTo(a.getText('body'), '第一段\n改過的第二段\n第三段', 'restore')
    expect(txns).toBe(1)
    b.getText('body').insert(b.getText('body').length, '！') // 同時在最後加字
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b))
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    expect(a.getText('body').toString()).toBe('第一段\n改過的第二段\n第三段！')
    expect(b.getText('body').toString()).toBe(a.getText('body').toString())
  })
})
