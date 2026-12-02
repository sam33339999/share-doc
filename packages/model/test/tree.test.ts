import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  ancestors, children, createNode, deleteForever, emptyTrash, findByTitle, isInTrash, moveNode, readTree,
  renameNode, restoreNode, trashNode, trashRoots,
} from '../src/tree'

const titles = (doc: Y.Doc, parent = '') => children(readTree(doc), parent).map((n) => n.title)

describe('檔案樹', () => {
  it('依建立順序排列，可以改名', () => {
    const doc = new Y.Doc()
    createNode(doc, { kind: 'note', title: 'A' })
    const b = createNode(doc, { kind: 'note', title: 'B' })
    createNode(doc, { kind: 'folder', title: 'C' })
    renameNode(doc, b, 'B2')
    expect(titles(doc)).toEqual(['A', 'B2', 'C'])
  })

  it('HTML 頁面是一種節點；認不得的種類（更新的版本加的）略過', () => {
    const doc = new Y.Doc()
    const h = createNode(doc, { kind: 'html', title: '儀表板' })
    const m = new Y.Map<unknown>()
    m.set('kind', 'whiteboard')
    m.set('title', '未來的種類')
    doc.getMap('nodes').set('future', m)
    const tree = readTree(doc)
    expect(tree.get(h)?.kind).toBe('html')
    expect(tree.has('future')).toBe(false)
    expect(findByTitle(tree, '儀表板')?.id).toBe(h)
  })

  it('移動：前、後、資料夾內', () => {
    const doc = new Y.Doc()
    const a = createNode(doc, { kind: 'note', title: 'A' })
    const b = createNode(doc, { kind: 'note', title: 'B' })
    const c = createNode(doc, { kind: 'note', title: 'C' })
    const f = createNode(doc, { kind: 'folder', title: 'F' })
    expect(moveNode(doc, c, a, 'before')).toBe(true)
    expect(titles(doc)).toEqual(['C', 'A', 'B', 'F'])
    expect(moveNode(doc, c, a, 'after')).toBe(true)
    expect(titles(doc)).toEqual(['A', 'C', 'B', 'F'])
    expect(moveNode(doc, b, f, 'inside')).toBe(true)
    expect(titles(doc)).toEqual(['A', 'C', 'F'])
    expect(titles(doc, f)).toEqual(['B'])
    expect(ancestors(readTree(doc), b).map((n) => n.title)).toEqual(['F'])
    expect(moveNode(doc, b, null)).toBe(true)
    expect(titles(doc)).toEqual(['A', 'C', 'F', 'B'])
  })

  it('不能把資料夾移進自己或子孫，也不能移進筆記', () => {
    const doc = new Y.Doc()
    const f = createNode(doc, { kind: 'folder', title: 'F' })
    const g = createNode(doc, { kind: 'folder', title: 'G', parent: f })
    const n = createNode(doc, { kind: 'note', title: 'N' })
    expect(moveNode(doc, f, g, 'inside')).toBe(false)
    expect(moveNode(doc, f, f, 'inside')).toBe(false)
    expect(moveNode(doc, f, n, 'inside')).toBe(false)
  })

  it('垃圾桶：丟掉資料夾會連同子孫一起隱藏，可以還原', () => {
    const doc = new Y.Doc()
    const f = createNode(doc, { kind: 'folder', title: 'F' })
    const n = createNode(doc, { kind: 'note', title: 'N', parent: f })
    trashNode(doc, f)
    expect(titles(doc)).toEqual([])
    expect(isInTrash(readTree(doc), n)).toBe(true)
    expect(trashRoots(readTree(doc)).map((x) => x.title)).toEqual(['F'])
    restoreNode(doc, f)
    expect(titles(doc)).toEqual(['F'])
    expect(titles(doc, f)).toEqual(['N'])
  })

  it('還原時如果父資料夾還在垃圾桶，移到根目錄', () => {
    const doc = new Y.Doc()
    const f = createNode(doc, { kind: 'folder', title: 'F' })
    const n = createNode(doc, { kind: 'note', title: 'N', parent: f })
    trashNode(doc, n)
    trashNode(doc, f)
    restoreNode(doc, n)
    expect(titles(doc)).toEqual(['N'])
  })

  it('永久刪除與清空垃圾桶', () => {
    const doc = new Y.Doc()
    const f = createNode(doc, { kind: 'folder', title: 'F' })
    const n = createNode(doc, { kind: 'note', title: 'N', parent: f })
    const keep = createNode(doc, { kind: 'note', title: 'K' })
    trashNode(doc, f)
    expect(emptyTrash(doc).sort()).toEqual([f, n].sort())
    expect([...readTree(doc).keys()]).toEqual([keep])
    expect(deleteForever(doc, keep)).toEqual([keep])
  })

  it('依標題找筆記（[[連結]]）', () => {
    const doc = new Y.Doc()
    const a = createNode(doc, { kind: 'note', title: '會議記錄' })
    createNode(doc, { kind: 'folder', title: 'Folder' })
    const t = readTree(doc)
    expect(findByTitle(t, ' 會議記錄 ')?.id).toBe(a)
    expect(findByTitle(t, 'folder')).toBeUndefined()
    trashNode(doc, a)
    expect(findByTitle(readTree(doc), '會議記錄')).toBeUndefined()
  })

  it('兩個副本同時移動和新增，合併後樹的結構一致', () => {
    const x = new Y.Doc()
    const f = createNode(x, { kind: 'folder', title: 'F' })
    const a = createNode(x, { kind: 'note', title: 'A' })
    const y = new Y.Doc()
    Y.applyUpdate(y, Y.encodeStateAsUpdate(x))
    moveNode(x, a, f, 'inside')
    createNode(y, { kind: 'note', title: 'B' })
    renameNode(y, a, 'A2')
    Y.applyUpdate(x, Y.encodeStateAsUpdate(y))
    Y.applyUpdate(y, Y.encodeStateAsUpdate(x))
    const snap = (d: Y.Doc) => JSON.stringify([...readTree(d).values()].sort((p, q) => (p.id < q.id ? -1 : 1)))
    expect(snap(x)).toBe(snap(y))
    expect(titles(x, f)).toEqual(['A2'])
  })
})
