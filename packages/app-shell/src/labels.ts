// 標籤的 React hooks：工作區的標籤清單、某篇筆記貼著的標籤、分類設定。資料結構見 packages/model/src/labels.ts。
import { isInTrash, labelsByNode, labelsMap, nodesMap, nodesWithLabel, readClassifySettings, readLabels, readNodeLabels, readTree, type ClassifySettings, type Label, type NodeLabels } from '@share-doc/model'
import { useEffect, useMemo, useState } from 'react'
import type * as Y from 'yjs'

/** 訂閱 Y 型別的變動，算出來的值沒變（用 key 比較）就不重畫。 */
function useDerived<T>(doc: Y.Doc, read: () => T, key: (v: T) => string, subscribe: (cb: () => void) => () => void, deps: unknown[]): T {
  const [state, setState] = useState(() => {
    const v = read()
    return { v, k: key(v) }
  })
  useEffect(() => {
    const update = () => {
      const v = read()
      const k = key(v)
      setState((prev) => (prev.k === k ? prev : { v, k }))
    }
    update()
    return subscribe(update)
  }, [doc, ...deps])
  return state.v
}

export function useLabels(doc: Y.Doc): Label[] {
  return useDerived(
    doc,
    () => readLabels(doc),
    (v) => JSON.stringify(v),
    (cb) => {
      const m = labelsMap(doc)
      m.observeDeep(cb)
      return () => m.unobserveDeep(cb)
    },
    [],
  )
}

const nodeLabelsKey = (v: NodeLabels) =>
  JSON.stringify([[...v.labels], [...v.suggested], [...v.dismissed], v.classified])

/** 某篇筆記貼著的標籤（已刪除的標籤會被過濾掉）。 */
export function useNodeLabels(doc: Y.Doc, nodeId: string): NodeLabels {
  const labels = useLabels(doc)
  const known = useMemo(() => new Set(labels.map((l) => l.id)), [labels])
  return useDerived(
    doc,
    () => readNodeLabels(doc, nodeId, known),
    nodeLabelsKey,
    (cb) => {
      // 節點上的欄位是巢狀的 Y.Map：其他節點的變動也會進來，但重算一個節點很便宜，結果沒變也不會重畫
      const m = nodesMap(doc)
      m.observeDeep(cb)
      return () => m.unobserveDeep(cb)
    },
    [nodeId, known],
  )
}

/** 每個標籤貼在幾篇筆記上（不算垃圾桶裡的）。設定頁用：開著的時候才算。 */
export function useLabelCounts(doc: Y.Doc): Record<string, number> {
  const labels = useLabels(doc)
  return useDerived(
    doc,
    () => {
      const tree = readTree(doc)
      return Object.fromEntries(labels.map((l) => [l.id, nodesWithLabel(doc, l.id).filter((id) => !isInTrash(tree, id)).length]))
    },
    (v) => JSON.stringify(v),
    (cb) => {
      const m = nodesMap(doc)
      m.observeDeep(cb)
      return () => m.unobserveDeep(cb)
    },
    [labels],
  )
}

/**
 * 側欄的色點：節點 ID → 這個節點貼著的標籤（照標籤清單的順序），編成一個字串（`[[顏色, 名稱], …]` 的 JSON）。
 * 用字串是為了讓檔案樹的項目可以直接比較：內容沒變就不重畫。
 */
export function useLabelDots(doc: Y.Doc): Record<string, string> {
  const labels = useLabels(doc)
  return useDerived(
    doc,
    () => {
      const out: Record<string, string> = {}
      if (!labels.length) return out
      for (const [id, ids] of labelsByNode(doc)) {
        const mine = labels.filter((l) => ids.includes(l.id)).map((l) => [l.color, l.name])
        if (mine.length) out[id] = JSON.stringify(mine)
      }
      return out
    },
    (v) => JSON.stringify(v),
    (cb) => {
      const m = nodesMap(doc)
      m.observeDeep(cb)
      return () => m.unobserveDeep(cb)
    },
    [labels],
  )
}

export function useClassifySettings(doc: Y.Doc): ClassifySettings {
  return useDerived(
    doc,
    () => readClassifySettings(doc),
    (v) => JSON.stringify(v),
    (cb) => {
      const m = doc.getMap('classify')
      m.observe(cb)
      return () => m.unobserve(cb)
    },
    [],
  )
}
