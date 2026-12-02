import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { addRow, initDatabase } from '../src/database'
import {
  applyTextChanges, findRowByTitle, formatGifFragment, parseGifFragment, isRowLinkTarget, linkRewrites, resolveLinkPath, rowLinkCandidates, rowsOf, scanWikiLinks,
  splitTarget,
} from '../src/links'
import { createNode, readTree, trashNode } from '../src/tree'

const targets = (s: string) => scanWikiLinks(s).map((m) => m.target)
const apply = (s: string, changes: ReturnType<typeof linkRewrites>) =>
  changes.reduce((acc, c) => acc.slice(0, c.from) + c.insert + acc.slice(c.to), s)

describe('scanWikiLinks（跟 Rust 的 links.rs 同樣的規則）', () => {
  it('目標、別名、範圍', () => {
    expect(targets('看 [[目標筆記]] 和 [[Other Page|別名]]')).toEqual(['目標筆記', 'Other Page'])
    const [m] = scanWikiLinks('xx [[任務/寫報告|看這裡]] yy')
    expect(m).toMatchObject({ from: 3, to: 17, targetFrom: 5, targetTo: 11, target: '任務/寫報告' })
  })

  it('不合法的不算；前面壞掉的不影響後面的；程式碼區塊裡的不算', () => {
    expect(targets('[[]] [[|x]] [[a\nb]] [[未關閉')).toEqual([])
    expect(targets('[[有[括號]]')).toEqual([])
    expect(targets('[[壞 [[好的]]')).toEqual(['好的'])
    expect(targets('[[外面]]\n```\n[[程式碼裡]]\n```\n~~~js\n[[也不算]]\n~~~\n[[後面]]')).toEqual(['外面', '後面'])
  })

  it('表格裡的 \\|：跳脫用的 \\ 不算標題（嵌入的 ![[頁面\\|400]] 也是）', () => {
    expect(targets('| [[目標\\|別名]] | ![[儀表板\\|400]] |')).toEqual(['目標', '儀表板'])
    expect(targets('[[路徑\\]]')).toEqual(['路徑\\'])
  })

  it('splitTarget：# 後面是片段', () => {
    expect(splitTarget('筆記#t=2.5')).toEqual({ path: '筆記', fragment: 't=2.5' })
    expect(splitTarget('筆記')).toEqual({ path: '筆記', fragment: null })
  })
})

describe('linkRewrites（改名時改寫連結）', () => {
  it('只改路徑，保留片段和顯示文字；不分大小寫；程式碼區塊不動', () => {
    const s = '[[舊名]] [[舊名|別名]] [[ 舊名 ]] [[OLD#t=3]] [[舊名稱]] [[其他]]\n```\n[[舊名]]\n```'
    expect(apply(s, linkRewrites(s, '舊名', '新名'))).toBe('[[新名]] [[新名|別名]] [[新名]] [[OLD#t=3]] [[舊名稱]] [[其他]]\n```\n[[舊名]]\n```')
    expect(apply('[[old#t=3]]', linkRewrites('[[old#t=3]]', 'OLD', 'New'))).toBe('[[New#t=3]]')
  })

  it('標題本身有 #（C#）：完全相同時整個換掉，不當成片段', () => {
    const s = '[[C#]] [[C#t=1]] [[C]]'
    expect(apply(s, linkRewrites(s, 'C#', 'CSharp'))).toBe('[[CSharp]] [[C#t=1]] [[C]]')
    expect(apply(s, linkRewrites(s, 'C', 'D'))).toBe('[[D#]] [[D#t=1]] [[D]]')
  })

  it('改名時表格裡的 \\| 保留下來', () => {
    const s = '| ![[儀表板\\|400]] | [[儀表板\\|看這裡]] |'
    expect(apply(s, linkRewrites(s, '儀表板', '新儀表板'))).toBe('| ![[新儀表板\\|400]] | [[新儀表板\\|看這裡]] |')
  })

  it('資料列的路徑；新名稱是空的就不改', () => {
    const s = '請看 [[任務/寫報告]] 和 [[任務]]'
    expect(apply(s, linkRewrites(s, '任務/寫報告', '任務/寫週報'))).toBe('請看 [[任務/寫週報]] 和 [[任務]]')
    expect(linkRewrites(s, '任務', '  ')).toEqual([])
  })

  it('applyTextChanges 套用到 Y.Text', () => {
    const doc = new Y.Doc()
    const text = doc.getText('body')
    text.insert(0, 'a [[x]] b [[x|y]]')
    applyTextChanges(text, linkRewrites(text.toString(), 'x', '新的'))
    expect(text.toString()).toBe('a [[新的]] b [[新的|y]]')
  })
})

describe('資料列連結', () => {
  function workspace() {
    const ws = new Y.Doc()
    const db = new Y.Doc()
    initDatabase(db, { title: '名稱', view: '表格' })
    const dbId = createNode(ws, { kind: 'database', title: '任務' })
    const r1 = addRow(db, { title: '寫報告' })
    const r2 = addRow(db, { title: '寫報告' }) // 同名，排在後面
    const r3 = addRow(db, { title: '開會' })
    return { ws, db, dbId, r1, r2, r3, loadRows: async (id: string) => (id === dbId ? rowsOf(db) : []) }
  }

  it('rowsOf 依列順序；同名時取第一個', () => {
    const { db, r1, r3 } = workspace()
    expect(rowsOf(db).map((r) => r.title)).toEqual(['寫報告', '寫報告', '開會'])
    expect(findRowByTitle(rowsOf(db), ' 寫報告 ')?.id).toBe(r1)
    expect(findRowByTitle(rowsOf(db), '開會')?.id).toBe(r3)
  })

  it('resolveLinkPath：筆記、資料庫本身、資料列、不存在的列、不存在', async () => {
    const { ws, dbId, r1, r3, loadRows } = workspace()
    const note = createNode(ws, { kind: 'note', title: '筆記' })
    const tree = readTree(ws)
    expect(await resolveLinkPath(tree, '筆記', loadRows)).toMatchObject({ kind: 'node', node: { id: note } })
    expect(await resolveLinkPath(tree, '任務', loadRows)).toMatchObject({ kind: 'node', node: { id: dbId } })
    expect(await resolveLinkPath(tree, '任務/寫報告', loadRows)).toEqual({ kind: 'row', dbId, rowId: r1 })
    expect(await resolveLinkPath(tree, '任務/ 開會 ', loadRows)).toEqual({ kind: 'row', dbId, rowId: r3 })
    expect(await resolveLinkPath(tree, '任務/新的一列', loadRows)).toEqual({ kind: 'missing-row', dbId, rowTitle: '新的一列' })
    expect(await resolveLinkPath(tree, '沒有/這個', loadRows)).toEqual({ kind: 'missing' })
  })

  it('標題剛好是「任務/寫報告」的筆記優先；資料庫標題本身有 / 也找得到', async () => {
    const { ws, loadRows } = workspace()
    const note = createNode(ws, { kind: 'note', title: '任務/寫報告' })
    expect(await resolveLinkPath(readTree(ws), '任務/寫報告', loadRows)).toMatchObject({ kind: 'node', node: { id: note } })

    const ws2 = new Y.Doc()
    const db2 = createNode(ws2, { kind: 'database', title: 'A/B' })
    expect(rowLinkCandidates(readTree(ws2), 'A/B/列').map((c) => c.db.id)).toEqual([db2])
  })

  it('垃圾桶裡的資料庫不算', async () => {
    const { ws, dbId, loadRows } = workspace()
    trashNode(ws, dbId)
    expect(await resolveLinkPath(readTree(ws), '任務/寫報告', loadRows)).toEqual({ kind: 'missing' })
  })

  it('isRowLinkTarget：被同名的列或同名的筆記蓋掉時不是', () => {
    const { ws, db, dbId, r1, r2 } = workspace()
    expect(isRowLinkTarget(readTree(ws), dbId, rowsOf(db), r1)).toBe(true)
    expect(isRowLinkTarget(readTree(ws), dbId, rowsOf(db), r2)).toBe(false)
    createNode(ws, { kind: 'note', title: '任務/寫報告' })
    expect(isRowLinkTarget(readTree(ws), dbId, rowsOf(db), r1)).toBe(false)
  })
})

describe('GIF 時間點片段', () => {
  it('解析 t、frame、seg 和名稱；不是時間點的片段回傳 null', () => {
    expect(parseGifFragment('t=2.5')).toEqual({ name: null, t: 2.5 })
    expect(parseGifFragment('frame=42')).toEqual({ name: null, frame: 42 })
    expect(parseGifFragment('seg=3')).toEqual({ name: null, seg: 3 })
    expect(parseGifFragment('demo.gif&t=1')).toEqual({ name: 'demo.gif', t: 1 })
    expect(parseGifFragment('a%26b.gif&frame=2')).toEqual({ name: 'a&b.gif', frame: 2 })
    expect(parseGifFragment('標題')).toBeNull()
    expect(parseGifFragment('t=abc')).toBeNull()
    expect(parseGifFragment('frame=0')).toBeNull()
    expect(parseGifFragment('seg=1.5')).toBeNull()
    expect(parseGifFragment(null)).toBeNull()
  })

  it('組出片段，名稱裡的特殊字元會編碼，解析回來一樣', () => {
    expect(formatGifFragment({ name: null, t: 2.456 })).toBe('t=2.46')
    expect(formatGifFragment({ name: 'demo.gif', t: 3 })).toBe('demo.gif&t=3')
    const f = { name: 'a&b#c|d[1].gif', frame: 7 }
    expect(formatGifFragment(f)).toBe('a%26b%23c%7Cd%5B1%5D.gif&frame=7')
    expect(parseGifFragment(formatGifFragment(f))).toEqual(f)
    // 編碼後放進 [[ ]] 也還是合法的連結
    expect(scanWikiLinks(`[[筆記#${formatGifFragment(f)}]]`)).toHaveLength(1)
  })
})
