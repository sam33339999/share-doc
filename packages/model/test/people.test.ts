import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { addView, boardMoveValue, initDatabase, readViews } from '../src/database'
import { addPerson, deletePerson, fileEntries, personIds, readPeople, renamePerson } from '../src/people'

describe('人員清單', () => {
  it('新增（同名不重複）、改名、刪除；依名稱排序', () => {
    const doc = new Y.Doc()
    const a = addPerson(doc, ' 小明 ')
    const b = addPerson(doc, 'Amy', '#2563eb')
    expect(addPerson(doc, 'amy')).toBe(b)
    expect(readPeople(doc).map((p) => p.name)).toEqual(['Amy', '小明'])
    expect(readPeople(doc)[0]!.color).toBe('#2563eb')
    renamePerson(doc, a, '小明（PM）')
    renamePerson(doc, a, '  ') // 空白名稱不改
    expect(readPeople(doc).find((p) => p.id === a)!.name).toBe('小明（PM）')
    deletePerson(doc, b)
    expect(readPeople(doc).map((p) => p.id)).toEqual([a])
    expect(() => addPerson(doc, '  ')).toThrow()
  })

  it('person 儲存格：去掉重複和已刪除的人員', () => {
    const doc = new Y.Doc()
    const a = addPerson(doc, '小明')
    expect(personIds([a, a, 'gone', 3], readPeople(doc))).toEqual([a])
    expect(personIds('x', readPeople(doc))).toEqual([])
  })

  it('看板用人員分組：拖到別的人只換掉來源那個人', () => {
    const exists = (id: string) => ['a', 'b', 'c'].includes(id)
    const prop = { type: 'person' as const, options: [] }
    expect(boardMoveValue(prop, ['a', 'b', 'gone'], 'a', 'c', exists)).toEqual(['b', 'c'])
    expect(boardMoveValue(prop, ['a', 'b'], 'a', 'b', exists)).toEqual(['b'])
    expect(boardMoveValue(prop, ['a'], 'a', '', exists)).toEqual([])
  })
})

describe('file 欄位', () => {
  const id = 'a'.repeat(64)
  it('讀出檔案，格式不對的跳過', () => {
    expect(fileEntries([{ id, name: '報告.pdf', mime: 'application/pdf', size: 10 }, { id: 'bad' }, 'x', null])).toEqual([
      { id, name: '報告.pdf', mime: 'application/pdf', size: 10 },
    ])
    expect(fileEntries('x')).toEqual([])
  })
})

describe('列表、相簿檢視', () => {
  it('新增時可以指定隱藏的欄位和封面', () => {
    const doc = new Y.Doc()
    initDatabase(doc, { title: '名稱', view: '表格' })
    const v = addView(doc, 'gallery', '相簿', null, null, { hidden: ['x'], cover: 'body' })
    const view = readViews(doc).find((x) => x.id === v)!
    expect(view).toMatchObject({ type: 'gallery', hidden: ['x'], cover: 'body' })
    expect(readViews(doc).find((x) => x.id !== v)!.cover).toBeNull()
  })
})
