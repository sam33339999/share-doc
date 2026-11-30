import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  addOption, addProp, addRow, addView, deleteProp, deleteRow, deleteView, initDatabase, moveProp, moveRow,
  readProps, readRow, readViews, rowOrder, setCell, updateProp, updateView,
} from '../src/database'

const names = { title: '名稱', view: '表格' }

describe('Database（Yjs 寫入端）', () => {
  it('初始化有標題欄位和預設檢視；重複初始化不會重複', () => {
    const doc = new Y.Doc()
    initDatabase(doc, names)
    initDatabase(doc, names)
    expect(readProps(doc).map((p) => [p.id, p.type])).toEqual([['title', 'title']])
    expect(readViews(doc)).toHaveLength(1)
  })

  it('兩個副本同時初始化，合併後仍然只有一個標題欄位和一個預設檢視', () => {
    const a = new Y.Doc()
    const b = new Y.Doc()
    initDatabase(a, names)
    initDatabase(b, names)
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b))
    expect(readProps(a)).toHaveLength(1)
    expect(readViews(a)).toHaveLength(1)
  })

  it('欄位：新增、排序、改型別不動資料、刪除時清掉檢視裡的引用', () => {
    const doc = new Y.Doc()
    initDatabase(doc, names)
    const price = addProp(doc, { name: '價格', type: 'text' })
    const tag = addProp(doc, { name: '標籤', type: 'select' })
    moveProp(doc, tag, price)
    expect(readProps(doc).map((p) => p.name)).toEqual(['名稱', '標籤', '價格'])

    const r = addRow(doc, { title: '蘋果' })
    setCell(doc, r, price, '120')
    updateProp(doc, price, { type: 'number' })
    expect(readRow(doc, r)?.[price]).toBe('120') // 原始值保留，Rust 讀取時才轉型

    const v = readViews(doc)[0]!.id
    updateView(doc, v, { sorts: [{ prop: price }], filters: [{ prop: price, op: 'gt', value: 1 }], groupBy: price, hidden: [price] })
    deleteProp(doc, price)
    const view = readViews(doc)[0]!
    expect(view.sorts).toEqual([])
    expect(view.filters).toEqual([])
    expect(view.groupBy).toBeNull()
    expect(view.hidden).toEqual([])
    deleteProp(doc, 'title')
    expect(readProps(doc).some((p) => p.id === 'title')).toBe(true) // 標題欄位不能刪
  })

  it('select 選項：同名不重複，輪流分配顏色', () => {
    const doc = new Y.Doc()
    initDatabase(doc, names)
    const s = addProp(doc, { name: '狀態', type: 'select' })
    const a = addOption(doc, s, '進行中')
    expect(addOption(doc, s, '進行中')).toBe(a)
    addOption(doc, s, '完成')
    const opts = readProps(doc).find((p) => p.id === s)!.options
    expect(opts.map((o) => o.name)).toEqual(['進行中', '完成'])
    expect(opts[0]!.color).not.toBe(opts[1]!.color)
  })

  it('資料列：新增在指定列之後、移動、空值會刪除 key、刪除列', () => {
    const doc = new Y.Doc()
    initDatabase(doc, names)
    const a = addRow(doc, { title: 'A' })
    const c = addRow(doc, { title: 'C' })
    const b = addRow(doc, { title: 'B' }, { after: a })
    const sorted = () => [a, b, c].sort((x, y) => (rowOrder(doc, x) < rowOrder(doc, y) ? -1 : 1))
    expect(sorted()).toEqual([a, b, c])
    moveRow(doc, c, null, a)
    expect(sorted()).toEqual([c, a, b])
    setCell(doc, a, 'title', '')
    expect(readRow(doc, a)).not.toHaveProperty('title')
    deleteRow(doc, b)
    expect(readRow(doc, b)).toBeNull()
  })

  it('檢視：新增看板、最後一個檢視不能刪', () => {
    const doc = new Y.Doc()
    initDatabase(doc, names)
    const s = addProp(doc, { name: '狀態', type: 'select' })
    const board = addView(doc, 'board', '看板', s)
    expect(readViews(doc).map((v) => v.type)).toEqual(['table', 'board'])
    expect(readViews(doc)[1]!.groupBy).toBe(s)
    deleteView(doc, board)
    deleteView(doc, readViews(doc)[0]!.id)
    expect(readViews(doc)).toHaveLength(1)
  })
})
