import type { WorkspaceInfo } from '@share-doc/host-api'
import { nodesMap, readTree, WORKSPACE_DOC_ID, type TreeNode } from '@share-doc/model'
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type * as Y from 'yjs'
import { useYDoc } from './host-context'

interface WorkspaceContextValue {
  info: WorkspaceInfo
  /** Workspace Doc（檔案樹）。 */
  doc: Y.Doc
  tree: Map<string, TreeNode>
}

const Ctx = createContext<WorkspaceContextValue | null>(null)

export function WorkspaceProvider({ info, children, fallback }: { info: WorkspaceInfo; children: ReactNode; fallback: ReactNode }) {
  const doc = useYDoc(WORKSPACE_DOC_ID)
  const [tree, setTree] = useState<Map<string, TreeNode> | null>(null)
  useEffect(() => {
    if (!doc) return
    const nodes = nodesMap(doc)
    const update = () => setTree(readTree(doc))
    update()
    nodes.observeDeep(update)
    return () => nodes.unobserveDeep(update)
  }, [doc])
  if (!doc || !tree) return <>{fallback}</>
  return <Ctx.Provider value={{ info, doc, tree }}>{children}</Ctx.Provider>
}

export function useWorkspace() {
  const v = useContext(Ctx)
  if (!v) throw new Error('useWorkspace 必須放在 WorkspaceProvider 裡面')
  return v
}
