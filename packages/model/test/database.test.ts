import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  addOption, addProp, addRow, addView, boardColumnValue, boardMoveValue, deleteProp, isSingleValue, linkedRowIds, deleteRow, deleteView, initDatabase, moveProp, moveRow,
  readProps, readRow, readViews, rowOrder, selectedOptionIds, setCell, updateProp, updateView,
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

  it('看板：新增卡片時依欄位型別給值', () => {
    expect(boardColumnValue('select', 'a')).toBe('a')
    expect(boardColumnValue('multi_select', 'a')).toEqual(['a'])
    expect(boardColumnValue('checkbox', 'true')).toBe(true)
    expect(boardColumnValue('checkbox', 'false')).toBeUndefined()
    expect(boardColumnValue('select', '')).toBeUndefined()
    expect(boardColumnValue('multi_select', '')).toBeUndefined()
  })

  it('看板拖曳：單選和核取方塊直接換成目標欄的值', () => {
    const select = { type: 'select' as const, options: opts('a', 'b') }
    const checkbox = { type: 'checkbox' as const, options: [] }
    expect(boardMoveValue(select, 'a', 'a', 'b')).toBe('b')
    expect(boardMoveValue(select, 'a', 'a', '')).toBeNull()
    expect(boardMoveValue(checkbox, false, 'false', 'true')).toBe(true)
    expect(boardMoveValue(checkbox, true, 'true', 'false')).toBeNull()
  })

  it('看板拖曳：多選只換掉來源欄的選項，其他選項保留', () => {
    const multi = { type: 'multi_select' as const, options: opts('a', 'b', 'c') }
    expect(boardMoveValue(multi, ['a', 'c'], 'a', 'b')).toEqual(['c', 'b'])
    expect(boardMoveValue(multi, ['a', 'b'], 'a', 'b'), '本來就有 b：只移除 a').toEqual(['b'])
    expect(boardMoveValue(multi, ['a', 'c'], 'a', ''), '拖到無值：只移除 a').toEqual(['c'])
    expect(boardMoveValue(multi, undefined, '', 'b'), '從無值拖出來：加上 b').toEqual(['b'])
    expect(boardMoveValue(multi, 'a', 'a', 'b'), '舊資料是字串也能處理').toEqual(['b'])
    expect(boardMoveValue(multi, ['c', 'c', 'a'], 'a', 'b'), '重複的選項只留一個').toEqual(['c', 'b'])
    expect(boardMoveValue(multi, ['gone', 'c', 'a'], 'a', 'b'), '已刪除的選項順便清掉').toEqual(['c', 'b'])

    // 寫回 Yjs：移除最後一個選項時欄位被清空，回到「無值」
    const doc = new Y.Doc()
    initDatabase(doc, names)
    const r = addRow(doc, { tags: ['a'] })
    setCell(doc, r, 'tags', boardMoveValue(multi, readRow(doc, r)?.tags, 'a', ''))
    expect(readRow(doc, r)).not.toHaveProperty('tags')
  })

  it('看板拖曳：relation 不限筆數時跟多選一樣，只能連一筆時就是搬家', () => {
    const exists = (id: string) => ['backlog', 'ing', 'done'].includes(id)
    const many = { type: 'relation' as const, options: [] }
    expect(boardMoveValue(many, ['ing', 'other'], 'ing', 'done', exists), '順便清掉不存在的列').toEqual(['done'])
    expect(boardMoveValue(many, ['ing', 'backlog'], 'ing', 'done', exists)).toEqual(['backlog', 'done'])
    expect(boardMoveValue(many, ['ing', 'done'], 'ing', 'done', exists)).toEqual(['done'])
    expect(boardMoveValue(many, ['ing', 'backlog'], 'ing', '', exists)).toEqual(['backlog'])

    const one = { type: 'relation' as const, options: [], limit: 1 }
    expect(boardMoveValue(one, ['ing'], 'ing', 'done', exists)).toEqual(['done'])
    expect(boardMoveValue(one, ['ing', 'backlog'], 'ing', 'done', exists), '舊資料有好幾筆也直接取代').toEqual(['done'])
    expect(boardMoveValue(one, ['ing'], 'ing', '', exists)).toBeNull()

    expect(boardColumnValue('relation', 'ing')).toEqual(['ing'])
    expect(boardColumnValue('relation', '')).toBeUndefined()
  })

  it('relation 的 rowId：去掉重複和不存在的列，只能連一筆時只取第一筆存在的', () => {
    const exists = (id: string) => id !== 'gone'
    expect(linkedRowIds({}, ['a', 'b', 'a'])).toEqual(['a', 'b'])
    expect(linkedRowIds({}, ['gone', 'a'], exists)).toEqual(['a'])
    expect(linkedRowIds({ limit: 1 }, ['gone', 'b', 'a'], exists)).toEqual(['b'])
    expect(linkedRowIds({ limit: 1 }, 'a')).toEqual([])
    expect(isSingleValue({ type: 'relation', limit: 1 })).toBe(true)
    expect(isSingleValue({ type: 'relation' })).toBe(false)
    expect(isSingleValue({ type: 'select' })).toBe(true)
    expect(isSingleValue({ type: 'multi_select', limit: 1 }), 'limit 只對 relation 有意義').toBe(false)
  })

  it('relation 欄位的 limit：讀得回來，取消時會刪掉', () => {
    const doc = new Y.Doc()
    initDatabase(doc, names)
    const id = addProp(doc, { name: '狀態', type: 'relation', target: 'db2', limit: 1 })
    expect(readProps(doc).find((p) => p.id === id)?.limit).toBe(1)
    updateProp(doc, id, { limit: undefined })
    expect(readProps(doc).find((p) => p.id === id)).not.toHaveProperty('limit', 1)
  })

  it('選項 id：去掉重複和已刪除的選項，單一字串也接受', () => {
    const prop = { options: opts('a', 'b') }
    expect(selectedOptionIds(prop, ['b', 'a', 'b', 'gone'])).toEqual(['b', 'a'])
    expect(selectedOptionIds(prop, 'a')).toEqual(['a'])
    expect(selectedOptionIds(prop, 'gone')).toEqual([])
    expect(selectedOptionIds(prop, [1, null, 'a'])).toEqual(['a'])
    expect(selectedOptionIds(prop, undefined)).toEqual([])
  })
})

const opts = (...ids: string[]) => ids.map((id) => ({ id, name: id.toUpperCase(), color: 'gray' }))
