import { DocRegistry, Presence, type Host } from '@share-doc/host-api'
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type * as Y from 'yjs'

export interface HostContextValue {
  host: Host
  registry: DocRegistry
  /** 共編的游標、在線狀態（每篇打開的文件一個 Awareness）。 */
  presence: Presence
}

const HostContext = createContext<HostContextValue | null>(null)

export function HostProvider({ host, children }: { host: Host; children: ReactNode }) {
  const [value] = useState(() => ({ host, registry: new DocRegistry(host), presence: new Presence(host) }))
  return <HostContext.Provider value={value}>{children}</HostContext.Provider>
}

/** 把已經有的 Host 交給另一個 React root（例如編輯器 widget 裡掛的嵌入頁面）。 */
export function HostValueProvider({ value, children }: { value: HostContextValue; children: ReactNode }) {
  return <HostContext.Provider value={value}>{children}</HostContext.Provider>
}

export function useHost() {
  const v = useContext(HostContext)
  if (!v) throw new Error('useHost 必須放在 HostProvider 裡面')
  return v
}

/** 取得某份文件的 Y.Doc；元件卸載時自動 release。 */
export function useYDoc(docId: string | null): Y.Doc | null {
  const { registry } = useHost()
  const [doc, setDoc] = useState<Y.Doc | null>(null)
  useEffect(() => {
    if (!docId) return
    let alive = true
    setDoc(null)
    void registry.acquire(docId).then((d) => alive && setDoc(d))
    return () => {
      alive = false
      registry.release(docId)
    }
  }, [docId, registry])
  return doc
}
