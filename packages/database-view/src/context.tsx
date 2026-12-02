import type { Computed, DocRegistry, Host } from '@share-doc/host-api'
import type { Person, PropDef } from '@share-doc/model'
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
  /** Workspace Doc：人員清單放在這裡（person 欄位）。 */
  workspace: Y.Doc
  people: Person[]
  /** 目前在線的共編者名稱（選人時當成建議）。 */
  onlineNames: () => string[]
  /** 工作區的成員（Relay 帳號）：選了會連到帳號，指派時通知他。 */
  members: WorkspaceMember[]
  /** 只能檢視（工作區的 viewer）：不顯示任何會修改資料的操作。 */
  readOnly: boolean
}

export interface WorkspaceMember {
  userId: string
  name: string
}

export const DbContext = createContext<DbContextValue | null>(null)

export function useDb() {
  const v = useContext(DbContext)
  if (!v) throw new Error('useDb 必須在 DatabaseView 裡面')
  return v
}
