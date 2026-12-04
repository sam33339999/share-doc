import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  acceptSuggestion, addLabel, addNodeLabel, applyClassification, contentHash, deleteLabel, dismissSuggestion, labelsRevision, moveLabel,
  needsClassification, NONE_CHOICE, nodesWithLabel, readClassifySettings, readLabels, readNodeLabels, removeNodeLabel, setClassifySettings, updateLabel,
} from '../src/labels'
import { createNode } from '../src/tree'

const mark = { hash: 'h', model: 'jev-1.14.0', rev: 'r' }

function setup() {
  const doc = new Y.Doc()
  const note = createNode(doc, { kind: 'note', title: '週會', parent: '' })
  const work = addLabel(doc, { name: '工作', description: '跟工作有關的會議、專案' })
  const life = addLabel(doc, { name: '生活', description: '日常' })
  return { doc, note, work, life }
}

describe('標籤清單', () => {
  it('新增（同名不重複）、改名、說明、刪除；依加入的順序', () => {
    const { doc, work, life } = setup()
    expect(addLabel(doc, { name: ' 工作 ' })).toBe(work)
    expect(readLabels(doc).map((l) => l.name)).toEqual(['工作', '生活'])
    updateLabel(doc, work, { name: '公司', description: ' 公司的事 ', auto: false })
    updateLabel(doc, work, { name: '  ' }) // 空白名稱不改
    const w = readLabels(doc).find((l) => l.id === work)!
    expect(w).toMatchObject({ name: '公司', description: '公司的事', auto: false })
    moveLabel(doc, life, -1)
    expect(readLabels(doc).map((l) => l.id)).toEqual([life, work])
    deleteLabel(doc, life)
    expect(readLabels(doc).map((l) => l.id)).toEqual([work])
    expect(() => addLabel(doc, { name: ' ' })).toThrow()
  })

  it('有預設顏色', () => {
    const { doc } = setup()
    expect(readLabels(doc).every((l) => l.color)).toBe(true)
  })
})

describe('筆記上的標籤', () => {
  it('手動貼、拿掉（記成拿掉過）、再手動貼回來', () => {
    const { doc, note, work } = setup()
    addNodeLabel(doc, note, work)
    expect([...readNodeLabels(doc, note).labels]).toEqual([[work, 'user']])
    expect(nodesWithLabel(doc, work)).toEqual([note])
    removeNodeLabel(doc, note, work)
    expect(readNodeLabels(doc, note).labels.size).toBe(0)
    expect(readNodeLabels(doc, note).dismissed.has(work)).toBe(true)
    addNodeLabel(doc, note, work)
    expect(readNodeLabels(doc, note).dismissed.has(work)).toBe(false)
  })

  it('已刪除的標籤在讀取時忽略', () => {
    const { doc, note, work, life } = setup()
    addNodeLabel(doc, note, work)
    addNodeLabel(doc, note, life)
    deleteLabel(doc, work)
    const known = new Set(readLabels(doc).map((l) => l.id))
    expect([...readNodeLabels(doc, note, known).labels.keys()]).toEqual([life])
  })
})

describe('套用分類結果', () => {
  it('信心 ≥ 門檻：直接貼上（來源 auto）', () => {
    const { doc, note, work } = setup()
    expect(applyClassification(doc, note, { choice: work, confidence: 0.9 }, { threshold: 0.8, mark, now: 1 })).toBe('applied')
    const l = readNodeLabels(doc, note)
    expect(l.labels.get(work)).toBe('auto')
    expect(l.classified).toEqual({ ...mark, at: 1 })
  })

  it('信心 < 門檻：變成建議；接受或關掉', () => {
    const { doc, note, work } = setup()
    expect(applyClassification(doc, note, { choice: work, confidence: 0.5 }, { threshold: 0.8, mark })).toBe('suggested')
    expect(readNodeLabels(doc, note).suggested.get(work)).toBe(0.5)
    acceptSuggestion(doc, note, work)
    expect(readNodeLabels(doc, note).labels.get(work)).toBe('auto')
    expect(readNodeLabels(doc, note).suggested.size).toBe(0)

    const { doc: d2, note: n2, work: w2 } = setup()
    applyClassification(d2, n2, { choice: w2, confidence: 0.5 }, { threshold: 0.8, mark })
    dismissSuggestion(d2, n2, w2)
    expect(readNodeLabels(d2, n2).suggested.size).toBe(0)
    expect(readNodeLabels(d2, n2).dismissed.has(w2)).toBe(true)
  })

  it('都不符合、被拿掉過、已經貼著、已刪除：不動，但記下分類過', () => {
    const { doc, note, work, life } = setup()
    expect(applyClassification(doc, note, { choice: NONE_CHOICE, confidence: 0.99 }, { threshold: 0.8, mark })).toBe('none')
    removeNodeLabel(doc, note, work)
    expect(applyClassification(doc, note, { choice: work, confidence: 0.99 }, { threshold: 0.8, mark })).toBe('skipped')
    addNodeLabel(doc, note, life)
    expect(applyClassification(doc, note, { choice: life, confidence: 0.99 }, { threshold: 0.8, mark })).toBe('skipped')
    expect(readNodeLabels(doc, note).labels.get(life)).toBe('user') // 手動貼的不會變成自動
    expect(applyClassification(doc, note, { choice: 'gone', confidence: 0.99 }, { threshold: 0.8, mark })).toBe('skipped')
    expect(readNodeLabels(doc, note).classified?.hash).toBe('h')
  })
})

describe('要不要重新分類', () => {
  it('內容、模型、標籤清單任何一個變了就要', () => {
    const { doc } = setup()
    const rev = labelsRevision(readLabels(doc))
    const m = { hash: contentHash('abc'), model: 'm', rev, at: 0 }
    expect(needsClassification(null, m.hash, 'm', rev)).toBe(true)
    expect(needsClassification(m, contentHash('abc'), 'm', rev)).toBe(false)
    expect(needsClassification(m, contentHash('abd'), 'm', rev)).toBe(true)
    expect(needsClassification(m, m.hash, 'm2', rev)).toBe(true)
    expect(needsClassification(m, m.hash, 'm', 'other')).toBe(true)
  })

  it('標籤清單的版本：說明變了才變，顏色、順序不影響；不參加自動分類的不算', () => {
    const { doc, work, life } = setup()
    const r0 = labelsRevision(readLabels(doc))
    updateLabel(doc, work, { color: 'red' })
    moveLabel(doc, life, -1)
    expect(labelsRevision(readLabels(doc))).toBe(r0)
    updateLabel(doc, work, { description: '新的說明' })
    const r1 = labelsRevision(readLabels(doc))
    expect(r1).not.toBe(r0)
    addLabel(doc, { name: '不分類' })
    const id = readLabels(doc).find((l) => l.name === '不分類')!.id
    updateLabel(doc, id, { auto: false })
    expect(labelsRevision(readLabels(doc))).toBe(r1)
  })

  it('雜湊固定、中文也能算', () => {
    expect(contentHash('')).toBe('cbf29ce484222325')
    expect(contentHash('中文')).toBe(contentHash('中文'))
    expect(contentHash('中文')).not.toBe(contentHash('中午'))
  })
})

describe('工作區的分類設定', () => {
  it('預設關、門檻 0.8；門檻限制在 0–1', () => {
    const doc = new Y.Doc()
    expect(readClassifySettings(doc)).toEqual({ enabled: false, threshold: 0.8 })
    setClassifySettings(doc, { enabled: true, threshold: 1.5 })
    expect(readClassifySettings(doc)).toEqual({ enabled: true, threshold: 1 })
  })
})

describe('同時貼標籤', () => {
  it('兩個人同時幫同一篇第一次貼標籤：合併後兩邊的都在', () => {
    const { doc: a, note, work, life } = setup()
    const b = new Y.Doc()
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    addNodeLabel(a, note, work)
    applyClassification(b, note, { choice: life, confidence: 0.99 }, { threshold: 0.8, mark })
    removeNodeLabel(b, note, work) // b 還沒看到 a 貼的「工作」，但拿掉的紀錄也要留下
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b))
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    for (const d of [a, b]) {
      const l = readNodeLabels(d, note)
      // a 貼的「工作」和 b 自動貼的「生活」都在（以前用巢狀 Y.Map 時只會留下一邊的）
      expect(l.labels.get(work)).toBe('user')
      expect(l.labels.get(life)).toBe('auto')
      expect(l.dismissed.has(work)).toBe(true)
    }
  })
})

describe('labelsByNode', () => {
  it('每個節點貼著的標籤；沒貼的不在裡面；建議和拿掉過的不算', async () => {
    const { labelsByNode, addLabel, addNodeLabel, createNode, dismissSuggestion } = await import('../src')
    const Y = await import('yjs')
    const ws = new Y.Doc()
    const a = createNode(ws, { kind: 'note', title: 'a' })
    const b = createNode(ws, { kind: 'note', title: 'b' })
    const work = addLabel(ws, { name: '工作' })
    const life = addLabel(ws, { name: '生活' })
    addNodeLabel(ws, a, work)
    addNodeLabel(ws, a, life)
    dismissSuggestion(ws, b, work)
    const m = labelsByNode(ws)
    expect([...m.keys()]).toEqual([a])
    expect(m.get(a)!.sort()).toEqual([work, life].sort())
  })
})
