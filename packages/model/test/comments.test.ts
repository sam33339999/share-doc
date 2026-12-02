import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  addReply, addThread, deleteMessage, deleteThread, editMessage, findMentions, readThreads, setResolved, type CommentAuthor,
} from '../src/comments'

const 甲: CommentAuthor = { id: 'u1', name: '甲' }
const 乙: CommentAuthor = { id: 'u2', name: '乙' }

function docWith(body: string) {
  const doc = new Y.Doc()
  doc.getText('body').insert(0, body)
  return doc
}

/** 兩份文件互相同步（模擬兩台裝置）。 */
function sync(a: Y.Doc, b: Y.Doc) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)))
}

describe('留言', () => {
  it('新增討論串、回覆、改、刪；記下選取的原文和範圍', () => {
    const doc = docWith('第一段很重要。\n第二段')
    const id = addThread(doc, { from: 0, to: 3, author: 甲, text: '這裡要改', at: 1 })
    const r = addReply(doc, id, { author: 乙, text: '好', at: 2 })!
    let [t] = readThreads(doc)
    expect(t).toMatchObject({ id, quote: '第一段', range: { from: 0, to: 3 }, resolved: null })
    expect(t!.messages.map((m) => `${m.author.name}:${m.text}`)).toEqual(['甲:這裡要改', '乙:好'])

    expect(editMessage(doc, id, r, '好，我來改', 3)).toBe(true)
    ;[t] = readThreads(doc)
    expect(t!.messages[1]).toMatchObject({ text: '好，我來改', edited: 3 })

    expect(deleteMessage(doc, id, r)).toBe(true)
    expect(readThreads(doc)[0]!.messages).toHaveLength(1)
    // 刪到沒有留言：整個討論串不見
    expect(deleteMessage(doc, id, t!.messages[0]!.id)).toBe(true)
    expect(readThreads(doc)).toEqual([])
    expect(addReply(doc, id, { author: 乙, text: 'x' })).toBeNull()
  })

  it('正文被改了，範圍跟著移動；在邊緣打字不算進去', () => {
    const doc = docWith('前面 重點 後面')
    addThread(doc, { from: 3, to: 5, author: 甲, text: '…' })
    const text = doc.getText('body')
    text.insert(0, '新的開頭，')
    text.insert(5 + 3, '[') // 範圍的開頭前面
    expect(readThreads(doc)[0]!.range).toEqual({ from: 9, to: 11 })
    text.insert(11, ']') // 範圍的結尾後面
    expect(text.toString().slice(9, 11)).toBe('重點')
    expect(readThreads(doc)[0]!.range).toEqual({ from: 9, to: 11 })
    text.insert(10, '大') // 範圍裡面
    expect(readThreads(doc)[0]!.range).toEqual({ from: 9, to: 12 })
  })

  it('原文被整段刪掉：討論串還在，範圍是 null', () => {
    const doc = docWith('前面 重點 後面')
    addThread(doc, { from: 3, to: 5, author: 甲, text: '…' })
    doc.getText('body').delete(2, 4)
    const [t] = readThreads(doc)
    expect(t!.range).toBeNull()
    expect(t!.quote).toBe('重點')
  })

  it('依位置排序；原文被刪掉的放最後', () => {
    const doc = docWith('一二三四五六')
    const c = addThread(doc, { from: 4, to: 5, author: 甲, text: 'c', at: 1 })
    const a = addThread(doc, { from: 0, to: 1, author: 甲, text: 'a', at: 2 })
    const gone = addThread(doc, { from: 2, to: 3, author: 甲, text: 'gone', at: 3 })
    doc.getText('body').delete(2, 1)
    expect(readThreads(doc).map((t) => t.id)).toEqual([a, c, gone])
  })

  it('解決、重新打開、刪除討論串', () => {
    const doc = docWith('abc')
    const id = addThread(doc, { from: 0, to: 1, author: 甲, text: 'x' })
    setResolved(doc, id, 乙, 9)
    expect(readThreads(doc)[0]!.resolved).toEqual({ by: 乙, at: 9 })
    setResolved(doc, id, null)
    expect(readThreads(doc)[0]!.resolved).toBeNull()
    expect(deleteThread(doc, id)).toBe(true)
    expect(readThreads(doc)).toEqual([])
  })

  it('兩台裝置同時回覆、同時編輯正文：都留下來，範圍正確', () => {
    const a = docWith('共編的段落')
    const b = new Y.Doc()
    sync(a, b)
    const id = addThread(a, { from: 0, to: 2, author: 甲, text: '開頭', at: 1 })
    sync(a, b)
    addReply(a, id, { author: 甲, text: 'A 的回覆', at: 2 })
    addReply(b, id, { author: 乙, text: 'B 的回覆', at: 2 })
    b.getText('body').insert(0, '>>')
    sync(a, b)
    for (const d of [a, b]) {
      const [t] = readThreads(d)
      expect(t!.messages.map((m) => m.text).sort()).toEqual(['A 的回覆', 'B 的回覆', '開頭'].sort())
      expect(t!.range).toEqual({ from: 2, to: 4 })
      expect(d.getText('body').toString().slice(2, 4)).toBe('共編')
    }
  })

  it('@提到：比對名稱（不分大小寫，長的名字先比）', () => {
    const people = [{ id: '1', name: '王小' }, { id: '2', name: '王小明' }, { id: '3', name: 'Amy' }]
    expect(findMentions('@王小明 和 @amy 看一下', people).map((p) => p.id)).toEqual(['2', '3'])
    expect(findMentions('@王小 看一下 @王小', people).map((p) => p.id)).toEqual(['1'])
    expect(findMentions('寄到 a@b.com', people)).toEqual([])
  })
})
