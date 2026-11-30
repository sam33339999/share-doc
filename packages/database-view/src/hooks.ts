import type { DocRegistry, Host, ViewResult } from '@share-doc/host-api'
import { useEffect, useReducer, useRef, useState } from 'react'
import type * as Y from 'yjs'

/** 取得 Y.Doc，並在它有任何變化時重新 render。 */
export function useLiveDoc(registry: DocRegistry, docId: string | null | undefined): { doc: Y.Doc | null; version: number } {
  const [doc, setDoc] = useState<Y.Doc | null>(null)
  const [version, bump] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    if (!docId) {
      setDoc(null)
      return
    }
    let alive = true
    let cleanup = () => {}
    void registry.acquire(docId).then((d) => {
      if (!alive) return
      const onUpdate = () => bump()
      d.on('update', onUpdate)
      cleanup = () => d.off('update', onUpdate)
      setDoc(d)
    })
    return () => {
      alive = false
      cleanup()
      registry.release(docId)
    }
  }, [docId, registry])
  return { doc, version }
}

/** 同時訂閱多份文件（relation 的目標資料庫），任何一份有變化就增加 version。 */
export function useLiveDocs(registry: DocRegistry, ids: string[]): { docs: Map<string, Y.Doc>; version: number } {
  const key = [...new Set(ids)].sort().join(',')
  const [docs, setDocs] = useState<Map<string, Y.Doc>>(new Map())
  const [version, bump] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    const list = key ? key.split(',') : []
    let alive = true
    const cleanups: (() => void)[] = []
    void Promise.all(list.map((id) => registry.acquire(id))).then((loaded) => {
      if (!alive) return
      const m = new Map<string, Y.Doc>()
      loaded.forEach((d, i) => {
        m.set(list[i]!, d)
        const onUpdate = () => bump()
        d.on('update', onUpdate)
        cleanups.push(() => d.off('update', onUpdate))
      })
      setDocs(m)
    })
    return () => {
      alive = false
      cleanups.forEach((c) => c())
      list.forEach((id) => registry.release(id))
    }
  }, [key, registry])
  return { docs, version }
}

/**
 * 執行檢視查詢。每次相關文件有變化（version 改變），先等 update 都送到 Rust，再重新查詢。
 * 用很短的 debounce 合併連續的修改（例如打字）。
 */
export function useViewQuery(host: Host, registry: DocRegistry, dbId: string, viewId: string | null, version: number | string) {
  const [result, setResult] = useState<ViewResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)
  useEffect(() => {
    if (!viewId) return
    const my = ++seq.current
    const timer = setTimeout(async () => {
      try {
        await registry.flush()
        const r = await host.queryView(dbId, viewId)
        if (my === seq.current) {
          setResult(r)
          setError(null)
        }
      } catch (e) {
        if (my === seq.current) setError(String(e))
      }
    }, 30)
    return () => clearTimeout(timer)
  }, [host, registry, dbId, viewId, version])
  return { result, error }
}
