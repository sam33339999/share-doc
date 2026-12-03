import type { RelaySharedNode, WorkspaceInfo } from '@share-doc/host-api'
import { nodesMap, readTree, WORKSPACE_DOC_ID, type TreeNode } from '@share-doc/model'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type * as Y from 'yjs'
import { useHost, useYDoc } from './host-context'

interface WorkspaceContextValue {
  info: WorkspaceInfo
  /** Workspace Doc（檔案樹）。 */
  doc: Y.Doc
  tree: Map<string, TreeNode>
}

const Ctx = createContext<WorkspaceContextValue | null>(null)
/** 只有 info 和 doc（檔案樹改了不會變）：檔案樹的每一項用這個，改一個標題才不會整棵樹重畫。 */
const DocCtx = createContext<Pick<WorkspaceContextValue, 'info' | 'doc'> | null>(null)

const sharedKey = (id: string) => `sd:shared:${id}`

/**
 * 訪客（只有單篇權限）看得到的頁面：Relay 不送檔案樹，清單另外向 Relay 要（`/api/rooms/{room}/shared`）。
 * 權限或標題改變時 Relay 會再送 Access（accessRev 加一），就重新抓。存在 localStorage，離線也看得到。
 */
function useSharedNodes(workspaceId: string): TreeNode[] {
  const { host } = useHost()
  const [nodes, setNodes] = useState<RelaySharedNode[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(sharedKey(workspaceId)) ?? '[]') as RelaySharedNode[]
    } catch {
      return []
    }
  })
  useEffect(() => {
    let last = -1
    return host.onSyncStatus((s) => {
      if (!s.guest || s.state !== 'online' || s.accessRev === last) return
      last = s.accessRev ?? 0
      void (async () => {
        const r = await host.relaySharedNodes()
        if (!r.ok) return
        localStorage.setItem(sharedKey(workspaceId), JSON.stringify(r.data))
        setNodes(r.data)
      })()
    })
  }, [host, workspaceId])
  return useMemo(() => nodes.map((n) => ({ id: n.id, kind: n.kind, title: n.title, parent: n.parent, order: n.order, trashed: false, created: 0 })), [nodes])
}

export function WorkspaceProvider({ info, children, fallback }: { info: WorkspaceInfo; children: ReactNode; fallback: ReactNode }) {
  const doc = useYDoc(WORKSPACE_DOC_ID)
  const shared = useSharedNodes(info.id)
  const [own, setOwn] = useState<Map<string, TreeNode> | null>(null)
  useEffect(() => {
    if (!doc) return
    const nodes = nodesMap(doc)
    const update = () => setOwn(readTree(doc))
    update()
    nodes.observeDeep(update)
    return () => nodes.unobserveDeep(update)
  }, [doc])
  // 訪客的檔案樹是空的，用分享給他的頁面；成員的清單是空的，不影響
  const tree = useMemo(() => {
    if (!own || !shared.length) return own
    const merged = new Map(own)
    for (const n of shared) if (!merged.has(n.id)) merged.set(n.id, n)
    return merged
  }, [own, shared])
  const stable = useMemo(() => (doc ? { info, doc } : null), [info, doc])
  if (!doc || !tree) return <>{fallback}</>
  return (
    <DocCtx.Provider value={stable}>
      <Ctx.Provider value={{ info, doc, tree }}>{children}</Ctx.Provider>
    </DocCtx.Provider>
  )
}

export function useWorkspace() {
  const v = useContext(Ctx)
  if (!v) throw new Error('useWorkspace 必須放在 WorkspaceProvider 裡面')
  return v
}

/** 跟 useWorkspace 一樣，但不含檔案樹：檔案樹改了不會讓元件重畫。 */
export function useWorkspaceDoc() {
  const v = useContext(DocCtx)
  if (!v) throw new Error('useWorkspaceDoc 必須放在 WorkspaceProvider 裡面')
  return v
}
