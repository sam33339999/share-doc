import { useT } from '@share-doc/i18n'
import { childrenByParent, createNode, isFolderGroup, moveNode, renameNode, trashNode, type DropPosition, type NodeKind, type TreeNode } from '@share-doc/model'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from '@share-doc/ui-kit/components/context-menu'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ChevronRight, Database, FileCode, FileText, Folder, FolderOpen } from 'lucide-react'
import { externalLink, formatRoute } from '@share-doc/host-api'
import { createContext, Fragment, memo, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent } from 'react'
import { toast } from 'sonner'
import { useHost } from '../host-context'
import { dotClass } from '../label-filter'
import { useLabelDots } from '../labels'
import { useNav } from '../stores'
import { useWorkspace, useWorkspaceDoc } from '../workspace-context'
import { ShareDialog } from './ShareDialog'
import { useReadOnly, useSyncStatusSelect } from './SyncPanel'

const DND_TYPE = 'application/x-share-doc-node'
/** 拖的是資料夾時多帶這個型別：dragover 時讀不到資料，只看得到型別，用來決定能放在哪裡（資料夾和頁面分組排，見 model 的 children）。 */
const DND_FOLDER = 'application/x-share-doc-folder'

export const kindIcon = (kind: NodeKind, open = false) =>
  kind === 'folder' ? (open ? FolderOpen : Folder) : kind === 'database' ? Database : kind === 'html' ? FileCode : FileText

export function useCreateNode() {
  const { doc } = useWorkspaceDoc()
  const t = useT()
  return (kind: NodeKind, parent = '') => {
    const { open, toggle, setRenaming } = useNav.getState()
    const title =
      kind === 'folder' ? t('tree.untitledFolder') : kind === 'database' ? t('tree.untitledDatabase') : kind === 'html' ? t('tree.untitledHtml') : ''
    const id = createNode(doc, { kind, title, parent })
    if (parent) toggle(parent, true)
    if (kind === 'folder') setRenaming(id)
    else open(id)
    return id
  }
}

function RenameInput({ node, onDone }: { node: TreeNode; onDone: () => void }) {
  const { doc } = useWorkspaceDoc()
  const [value, setValue] = useState(node.title)
  const commit = () => {
    if (value.trim() && value !== node.title) renameNode(doc, node.id, value.trim())
    onDone()
  }
  return (
    <input
      autoFocus
      aria-label="rename"
      className="min-w-0 flex-1 rounded border bg-background px-1 text-sm outline-none ring-2 ring-ring/40"
      value={value}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit()
        if (e.key === 'Escape') onDone()
      }}
      onClick={(e) => e.stopPropagation()}
    />
  )
}

// ── 大型工作區（上萬頁）：檔案樹只重畫有變的項目 ──
// TreeView 一次算好每一層的子節點（childrenByParent），沒變的節點和清單沿用上一次的物件；
// TreeItem 用 memo，只訂閱自己用到的狀態（目前打開的是不是自己、自己有沒有展開、權限），
// 所以改一個標題、打開快速切換、同步狀態變了，都不會讓整棵樹重畫。

const EMPTY: TreeNode[] = []
const sameNode = (a: TreeNode, b: TreeNode) =>
  a.id === b.id && a.kind === b.kind && a.title === b.title && a.parent === b.parent && a.order === b.order && a.trashed === b.trashed && a.created === b.created

/** 沒變的節點、沒變的子節點清單沿用 prev 的物件。 */
function shareChildren(prev: Map<string, TreeNode[]> | null, next: Map<string, TreeNode[]>): Map<string, TreeNode[]> {
  if (!prev) return next
  const old = new Map<string, TreeNode>()
  for (const list of prev.values()) for (const n of list) old.set(n.id, n)
  const out = new Map<string, TreeNode[]>()
  for (const [parent, list] of next) {
    const reused = list.map((n) => {
      const o = old.get(n.id)
      return o && sameNode(o, n) ? o : n
    })
    const before = prev.get(parent)
    out.set(parent, before && before.length === reused.length && before.every((n, i) => n === reused[i]) ? before : reused)
  }
  return out
}

/** 各層子節點的共用 store：資料夾只在自己的子節點清單換了的時候重畫。 */
class ChildrenStore {
  map = new Map<string, TreeNode[]>()
  listeners = new Set<() => void>()
  subscribe = (cb: () => void) => {
    this.listeners.add(cb)
    return () => void this.listeners.delete(cb)
  }
  emit() {
    for (const l of this.listeners) l()
  }
}
const ChildrenCtx = createContext<ChildrenStore | null>(null)

/** 每個節點的標籤色點（useLabelDots 的字串）：項目只在自己的色點變了的時候重畫。 */
class DotsStore {
  map: Record<string, string> = {}
  listeners = new Set<() => void>()
  subscribe = (cb: () => void) => {
    this.listeners.add(cb)
    return () => void this.listeners.delete(cb)
  }
  emit() {
    for (const l of this.listeners) l()
  }
}
const DotsCtx = createContext<DotsStore | null>(null)

/** 標題後面的色點：這一頁貼著哪些標籤（滑過去看得到名稱）。 */
function LabelDots({ id }: { id: string }) {
  const store = useContext(DotsCtx)!
  const raw = useSyncExternalStore(store.subscribe, () => store.map[id] ?? '')
  if (!raw) return null
  const dots = JSON.parse(raw) as [string, string][]
  return (
    <span className="ml-auto flex shrink-0 items-center gap-0.5 pl-1" title={dots.map(([, name]) => name).join('、')} data-testid="tree-label-dots">
      {dots.map(([color, name]) => (
        <span key={name} className={cn('size-2 rounded-full', dotClass(color))} data-label={name} />
      ))}
    </span>
  )
}

function useChildren(id: string): TreeNode[] {
  const store = useContext(ChildrenCtx)!
  return useSyncExternalStore(store.subscribe, () => store.map.get(id) ?? EMPTY)
}

const TreeItem = memo(function TreeItem({ node, depth }: { node: TreeNode; depth: number }) {
  const t = useT()
  const { host } = useHost()
  const { doc, info } = useWorkspaceDoc()
  const isCurrent = useNav((s) => s.current === node.id)
  const isOpen = useNav((s) => s.expanded.has(node.id))
  const isRenaming = useNav((s) => s.renaming === node.id)
  const { open, toggle, setRenaming } = useNav.getState()
  const route = { workspace: info.id, doc: node.id, row: null }
  const openInWindow = () => void host.openWindow(formatRoute(route)).catch((e) => toast.error(t('error.generic', { message: String(e) })))
  const copyLink = () =>
    void navigator.clipboard
      .writeText(externalLink(host.platform, route))
      .then(() => toast.success(t('tree.linkCopied')))
      .catch((e) => toast.error(t('error.generic', { message: String(e) })))
  const create = useCreateNode()
  const readOnly = useReadOnly()
  const owner = useSyncStatusSelect((s) => s.role === 'owner')
  const [sharing, setSharing] = useState(false)
  const [drop, setDrop] = useState<DropPosition | null>(null)
  const isFolder = node.kind === 'folder'
  const Icon = kindIcon(node.kind, isOpen)
  const allKids = useChildren(node.id)
  const kids = isFolder && isOpen ? allKids : EMPTY
  const label = node.title || t('note.titlePlaceholder')

  // 資料夾和頁面分組排，只能放在同一組的前後：拖頁面到資料夾上只能放進去，拖資料夾到頁面上不能放（null）
  const position = (e: DragEvent<HTMLElement>): DropPosition | null => {
    const draggingFolder = e.dataTransfer.types.includes(DND_FOLDER)
    if (draggingFolder !== isFolder) return isFolder ? 'inside' : null
    const r = e.currentTarget.getBoundingClientRect()
    const y = (e.clientY - r.top) / r.height
    if (isFolder) return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside'
    return y < 0.5 ? 'before' : 'after'
  }

  const row = (
          <div
            data-testid="tree-item"
            data-node-id={node.id}
            data-kind={node.kind}
            className={cn(
              'sd-tree-item group relative flex h-7 cursor-pointer items-center gap-1 rounded-md pr-2 text-sm hover:bg-sidebar-accent',
              isCurrent && 'bg-sidebar-accent font-medium',
              drop === 'inside' && 'ring-2 ring-primary/50',
            )}
            style={{ paddingLeft: 8 + depth * 14 }}
            draggable={!readOnly && !isRenaming}
            onDragStart={(e) => {
              e.dataTransfer.setData(DND_TYPE, node.id)
              if (isFolder) e.dataTransfer.setData(DND_FOLDER, '')
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragOver={(e) => {
              if (readOnly || !e.dataTransfer.types.includes(DND_TYPE)) return
              const pos = position(e)
              setDrop(pos)
              if (pos) e.preventDefault()
            }}
            onDragLeave={() => setDrop(null)}
            onDrop={(e) => {
              e.preventDefault()
              const id = e.dataTransfer.getData(DND_TYPE)
              const pos = position(e)
              setDrop(null)
              if (id && pos && moveNode(doc, id, node.id, pos) && pos === 'inside') toggle(node.id, true)
            }}
            onClick={(e) => {
              if (isFolder) toggle(node.id)
              else if (e.ctrlKey || e.metaKey) openInWindow() // Ctrl / ⌘ + 點一下：在新視窗（新分頁）開
              else open(node.id)
            }}
            onAuxClick={(e) => {
              // 滑鼠中鍵：在新視窗（新分頁）開
              if (e.button === 1 && !isFolder) {
                e.preventDefault()
                openInWindow()
              }
            }}
            onDoubleClick={() => !readOnly && setRenaming(node.id)}
            onKeyDown={(e) => {
              if (e.key === 'F2' && !readOnly) setRenaming(node.id)
            }}
            tabIndex={0}
          >
            {drop === 'before' && <span className="absolute inset-x-1 top-0 h-0.5 rounded bg-primary" />}
            {drop === 'after' && <span className="absolute inset-x-1 bottom-0 h-0.5 rounded bg-primary" />}
            <ChevronRight
              className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', !isFolder && 'invisible', isOpen && 'rotate-90')}
            />
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            {isRenaming ? (
              <RenameInput node={node} onDone={() => setRenaming(null)} />
            ) : (
              <span className={cn('sd-tree-title truncate', !node.title && 'text-muted-foreground')} title={label}>{label}</span>
            )}
            {!isFolder && !isRenaming && <LabelDots id={node.id} />}
          </div>
  )
  return (
    <li role="treeitem" aria-expanded={isFolder ? isOpen : undefined} aria-selected={isCurrent}>
      <ContextMenu>
        <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
        <ContextMenuContent>
          {!isFolder && (
            <>
              <ContextMenuItem onSelect={openInWindow} data-testid="tree-open-window">
                {host.platform === 'web' ? t('tree.openInNewTab') : t('tree.openInNewWindow')}
              </ContextMenuItem>
              <ContextMenuItem onSelect={copyLink} data-testid="tree-copy-link">
                {t('tree.copyLink')}
              </ContextMenuItem>
              {!readOnly && <ContextMenuSeparator />}
            </>
          )}
          {!readOnly && (
            <>
              {isFolder && (
                <>
                  <ContextMenuItem onSelect={() => create('note', node.id)}>{t('tree.newNote')}</ContextMenuItem>
                  <ContextMenuItem onSelect={() => create('database', node.id)}>{t('tree.newDatabase')}</ContextMenuItem>
                  <ContextMenuItem onSelect={() => create('html', node.id)} data-testid="tree-new-html">{t('tree.newHtml')}</ContextMenuItem>
                  <ContextMenuItem onSelect={() => create('folder', node.id)}>{t('tree.newFolder')}</ContextMenuItem>
                  <ContextMenuSeparator />
                </>
              )}
              <ContextMenuItem onSelect={() => setRenaming(node.id)}>{t('tree.rename')}</ContextMenuItem>
              {owner && (
                <ContextMenuItem onSelect={() => setSharing(true)} data-testid="tree-share">
                  {t('share.button')}
                </ContextMenuItem>
              )}
              {node.parent && <ContextMenuItem onSelect={() => moveNode(doc, node.id, null)}>{t('tree.moveToRoot')}</ContextMenuItem>}
              <ContextMenuSeparator />
              <ContextMenuItem
                variant="destructive"
                onSelect={() => {
                  trashNode(doc, node.id)
                  if (useNav.getState().current === node.id) open(null)
                }}
              >
                {t('tree.moveToTrash')}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {owner && sharing && <ShareDialog open onClose={() => setSharing(false)} node={node} />}
      {kids.length > 0 && (
        <ul role="group">
          {kids.map((k) => (
            <TreeItem key={k.id} node={k} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  )
})

export function TreeView() {
  const t = useT()
  const { doc, tree } = useWorkspace()
  const [store] = useState(() => new ChildrenStore())
  const prev = useRef<Map<string, TreeNode[]> | null>(null)
  const byParent = useMemo(() => shareChildren(prev.current, childrenByParent(tree)), [tree])
  prev.current = byParent
  // 先換掉內容讓這次重畫的項目讀到新的，再通知被 memo 跳過的資料夾
  store.map = byParent
  useLayoutEffect(() => store.emit(), [store, byParent])
  const roots = byParent.get('') ?? EMPTY
  const [dotsStore] = useState(() => new DotsStore())
  const dots = useLabelDots(doc)
  dotsStore.map = dots
  useLayoutEffect(() => dotsStore.emit(), [dotsStore, dots])
  const [over, setOver] = useState(false)
  const readOnly = useReadOnly()
  return (
    <div
      className={cn('min-h-24 flex-1', over && 'bg-sidebar-accent/40')}
      onDragOver={(e) => {
        if (readOnly || e.target !== e.currentTarget || !e.dataTransfer.types.includes(DND_TYPE)) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false)
        if (e.target !== e.currentTarget) return
        const id = e.dataTransfer.getData(DND_TYPE)
        if (id) moveNode(doc, id, null)
      }}
    >
      {roots.length === 0 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">{t('tree.empty')}</p>
      ) : (
        <ChildrenCtx.Provider value={store}>
        <DotsCtx.Provider value={dotsStore}>
        <ul role="tree" aria-label={t('tree.label')} data-region="tree" className="px-1">
          {roots.map((n, i) => (
            <Fragment key={n.id}>
              {/* 最上層的資料夾和頁面中間畫一條線 */}
              {i > 0 && isFolderGroup(roots[i - 1]!) && !isFolderGroup(n) && (
                <li role="none" aria-hidden className="mx-2 my-1 border-t" data-testid="tree-group-divider" />
              )}
              <TreeItem node={n} depth={0} />
            </Fragment>
          ))}
        </ul>
        </DotsCtx.Provider>
        </ChildrenCtx.Provider>
      )}
    </div>
  )
}
