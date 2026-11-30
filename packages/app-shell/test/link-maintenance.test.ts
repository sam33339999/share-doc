import { addRow, createNode, initDatabase, readTree, renameNode, rowsOf, setCell } from '@share-doc/model'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { LinkMaintainer } from '../src/link-maintenance'

function setup() {
  const ws = new Y.Doc()
  const db = new Y.Doc()
  initDatabase(db, { title: '名稱', view: '表格' })
  const dbId = createNode(ws, { kind: 'database', title: '任務' })
  const calls: { from: string; to: string }[][] = []
  const m = new LinkMaintainer({
    tree: () => readTree(ws),
    loadRows: async () => rowsOf(db),
    rewrite: async (r) => {
      calls.push(r)
      return 1
    },
  })
  return { ws, db, dbId, m, calls }
}

describe('LinkMaintainer（改名後更新連結）', () => {
  it('打字過程中的多次改名合併成一次「最初 → 最後」', async () => {
    const { ws, m, calls } = setup()
    const id = createNode(ws, { kind: 'note', title: '舊' })
    for (const title of ['舊名', '新', '新名字']) {
      const prev = readTree(ws).get(id)!.title
      renameNode(ws, id, title)
      m.nodeRenamed(id, prev, title)
    }
    await m.flush()
    expect(calls).toEqual([[{ from: '舊', to: '新名字' }]])
  })

  it('標題暫時清空時先不處理，打完新標題再改', async () => {
    const { ws, m, calls } = setup()
    const id = createNode(ws, { kind: 'note', title: 'A' })
    renameNode(ws, id, '')
    m.nodeRenamed(id, 'A', '')
    await m.flush()
    expect(calls).toEqual([])
    renameNode(ws, id, 'B')
    m.nodeRenamed(id, '', 'B')
    await m.flush()
    expect(calls).toEqual([[{ from: 'A', to: 'B' }]])
  })

  it('被較早建立的同名筆記蓋掉的、或新名字會被蓋掉的，不改', async () => {
    const { ws, m, calls } = setup()
    createNode(ws, { kind: 'note', title: '同名' })
    const later = createNode(ws, { kind: 'note', title: '同名' })
    // 確保 later 比較晚建立
    ws.getMap('nodes').get(later) instanceof Y.Map && (ws.getMap('nodes').get(later) as Y.Map<unknown>).set('created', Date.now() + 1000)
    renameNode(ws, later, '別的')
    m.nodeRenamed(later, '同名', '別的')

    createNode(ws, { kind: 'note', title: '已存在' })
    const c = createNode(ws, { kind: 'note', title: 'C' })
    ;(ws.getMap('nodes').get(c) as Y.Map<unknown>).set('created', Date.now() + 1000)
    renameNode(ws, c, '已存在')
    m.nodeRenamed(c, 'C', '已存在')
    await m.flush()
    expect(calls).toEqual([])
  })

  it('資料庫改名：連帶 [[舊資料庫/列]]', async () => {
    const { ws, db, dbId, m, calls } = setup()
    addRow(db, { title: '寫報告' })
    addRow(db, { title: '開會' })
    renameNode(ws, dbId, '工作')
    m.nodeRenamed(dbId, '任務', '工作')
    await m.flush()
    expect(calls[0]).toEqual([
      { from: '任務', to: '工作' },
      { from: '任務/寫報告', to: '工作/寫報告' },
      { from: '任務/開會', to: '工作/開會' },
    ])
  })

  it('資料列改名；被排在前面的同名列蓋掉時不改', async () => {
    const { db, dbId, m, calls } = setup()
    const r1 = addRow(db, { title: '寫報告' })
    const r2 = addRow(db, { title: '寫報告' })
    setCell(db, r1, 'title', '寫週報')
    m.rowRenamed(dbId, db, r1, '寫報告', '寫週報')
    setCell(db, r2, 'title', '其他')
    m.rowRenamed(dbId, db, r2, '寫報告', '其他') // 原本就被 r1 蓋掉
    await m.flush()
    expect(calls).toEqual([[{ from: '任務/寫報告', to: '任務/寫週報' }]])
  })
})
