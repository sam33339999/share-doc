import { describe, expect, it } from 'vitest'
import { cardKey, clozeParts, lineCard, parseCards } from '../src/cards'

const cards = (body: string) => parseCards('doc', body).map(({ key: _, ...c }) => c)

describe('複習卡片的語法', () => {
  it('問答：`問題 :: 答案`，清單、待辦、引文、標題裡都可以', () => {
    expect(cards('首都 :: 台北')).toEqual([{ kind: 'qa', front: '首都', back: '台北', line: 0 }])
    expect(cards('- 一 :: 1\n  1. 二 :: 2\n- [ ] 三 :: 3\n> 四 :: 4\n## 五 :: 5').map((c) => [c.front, c.back, c.line])).toEqual([
      ['一', '1', 0], ['二', '2', 1], ['三', '3', 2], ['四', '4', 3], ['五', '5', 4],
    ])
    // 答案裡還有 `::` 的話，第一個才是分隔
    expect(cards('a :: b :: c')[0]).toMatchObject({ front: 'a', back: 'b :: c' })
  })

  it('不算卡片的：兩邊沒有空白、少一邊、程式碼、表格', () => {
    expect(cards('std::vec::Vec\n問題 ::\n :: 答案\n`a :: b`\n| a :: b | c |\n```\n問 :: 答\n{{空}}\n```\n~~~\n問 :: 答\n~~~')).toEqual([])
    expect(cards('{{ }} 和 {{}} 都是空的')).toEqual([])
  })

  it('挖空：一行一張，所有的空一起；也認 Anki 的 c1::', () => {
    expect(cards('台灣最高的山是{{玉山}}，高 {{c1::3952}} 公尺')).toEqual([{ kind: 'cloze', front: '台灣最高的山是{{玉山}}，高 {{c1::3952}} 公尺', back: '', line: 0 }])
    expect(clozeParts('台灣最高的山是{{玉山}}，高 {{c1::3952}} 公尺')).toEqual([
      { text: '台灣最高的山是', blank: false }, { text: '玉山', blank: true }, { text: '，高 ', blank: false }, { text: '3952', blank: true }, { text: ' 公尺', blank: false },
    ])
    expect(cards('- 行內程式碼 `{{不算}}` 但 {{這個}} 算')[0]).toMatchObject({ kind: 'cloze', front: '行內程式碼 `{{不算}}` 但 {{這個}} 算' })
    // 同一行有 :: 又有 {{}}：問答
    expect(cards('問 {{x}} :: 答')[0]).toMatchObject({ kind: 'qa' })
  })

  it('摘錄：引文最後一行連回書裡；沒有文字的（只有截圖）不算', () => {
    const body = '> 第一段\n> 第二段\n>\n> — [第三章 \\[上\\] · 35%](book:0123456789abcdef#i=2&f=0.350)\n\n一般的段落\n\n> 普通引文 :: 也可以是問答\n\n— [第 3 頁](book:0123456789abcdef#i=2&f=0)\n'
    expect(cards(body)).toEqual([
      { kind: 'excerpt', front: '第一段\n第二段', back: '第三章 [上] · 35%', line: 0, href: 'book:0123456789abcdef#i=2&f=0.350' },
      { kind: 'qa', front: '普通引文', back: '也可以是問答', line: 7 },
    ])
    // 摘錄裡的 `::` 不會另外變成問答
    expect(cards('> a :: b\n>\n> — [x](book:0123456789abcdef)').map((c) => c.kind)).toEqual(['excerpt'])
  })

  it('ID：跟哪一頁、問題有關，跟答案、空白、位置無關；同一頁重複的只算一張', () => {
    const key = (doc: string, body: string) => parseCards(doc, body)[0]!.key
    expect(key('a', '首都 :: 台北')).toBe(key('a', '\n\n- 首都   ::  臺北市'))
    expect(key('a', '首都 :: 台北')).not.toBe(key('b', '首都 :: 台北'))
    expect(key('a', '首都 :: 台北')).not.toBe(key('a', '首都是 :: 台北'))
    expect(key('a', '首都是{{台北}}')).toBe(cardKey('a', 'cloze', '首都是台北'))
    expect(parseCards('a', '首都 :: 台北\n首都 :: 高雄')).toHaveLength(1)
  })

  it('lineCard 回報記號的位置（編輯器畫樣式用）', () => {
    expect(lineCard('- 問 :: 答')).toEqual({ kind: 'qa', start: 2, separator: 3 })
    expect(lineCard('> a{{b}}')).toEqual({ kind: 'cloze', start: 2, clozes: [{ from: 3, to: 8, innerFrom: 5, innerTo: 6 }] })
    expect(lineCard('{{c12::b}}')!.clozes).toEqual([{ from: 0, to: 10, innerFrom: 7, innerTo: 8 }])
    expect(lineCard('一般的字')).toBeNull()
  })
})
