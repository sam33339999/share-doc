import type { Computed, DocRegistry, Host } from '@share-doc/host-api'
import type { PropDef } from '@share-doc/model'
import { createContext, useContext } from 'react'
import type * as Y from 'yjs'

export interface DatabaseInfo {
  id: string
  title: string
}

export interface DbContextValue {
  host: Host
  registry: DocRegistry
  dbId: string
  doc: Y.Doc
  props: PropDef[]
  /** relation 目標資料庫的 Doc（用來列出可以連結的資料列）。 */
  targets: Map<string, Y.Doc>
  databases: DatabaseInfo[]
  computed: (rowId: string, propId: string) => Computed | undefined
  openRow: (rowId: string) => void
}

export const DbContext = createContext<DbContextValue | null>(null)

export function useDb() {
  const v = useContext(DbContext)
  if (!v) throw new Error('useDb 必須在 DatabaseView 裡面')
  return v
}
