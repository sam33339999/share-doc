import { useT } from '@share-doc/i18n'
import { children, createNode, moveNode, renameNode, trashNode, type DropPosition, type NodeKind, type TreeNode } from '@share-doc/model'
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from '@share-doc/ui-kit/components/context-menu'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ChevronRight, Database, FileCode, FileText, Folder, FolderOpen } from 'lucide-react'
import { externalLink, formatRoute } from '@share-doc/host-api'
import { useState, type DragEvent } from 'react'
import { toast } from 'sonner'
import { useHost } from '../host-context'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { ShareDialog } from './ShareDialog'
import { useReadOnly, useSyncStatus } from './SyncPanel'

const DND_TYPE = 'application/x-share-doc-node'

export const kindIcon = (kind: NodeKind, open = false) =>
  kind === 'folder' ? (open ? FolderOpen : Folder) : kind === 'database' ? Database : kind === 'html' ? FileCode : FileText

export function useCreateNode() {
  const { doc } = useWorkspace()
  const t = useT()
  const { open, toggle, setRenaming } = useNav()
  return (kind: NodeKind, parent = '') => {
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
  const { doc } = useWorkspace()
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

function TreeItem({ node, depth }: { node: TreeNode; depth: number }) {
  const t = useT()
  const { host } = useHost()
  const { doc, tree, info } = useWorkspace()
  const { current, open, expanded, toggle, renaming, setRenaming } = useNav()
  const route = { workspace: info.id, doc: node.id, row: null }
  const openInWindow = () => void host.openWindow(formatRoute(route)).catch((e) => toast.error(t('error.generic', { message: String(e) })))
  const copyLink = () =>
    void navigator.clipboard
      .writeText(externalLink(host.platform, route))
      .then(() => toast.success(t('tree.linkCopied')))
      .catch((e) => toast.error(t('error.generic', { message: String(e) })))
  const create = useCreateNode()
  const readOnly = useReadOnly()
  const owner = useSyncStatus().role === 'owner'
  const [sharing, setSharing] = useState(false)
  const [drop, setDrop] = useState<DropPosition | null>(null)
  const isFolder = node.kind === 'folder'
  const isOpen = expanded.has(node.id)
  const Icon = kindIcon(node.kind, isOpen)
  const kids = isFolder && isOpen ? children(tree, node.id) : []
  const label = node.title || t('note.titlePlaceholder')

  const position = (e: DragEvent<HTMLElement>): DropPosition => {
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
              current === node.id && 'bg-sidebar-accent font-medium',
              drop === 'inside' && 'ring-2 ring-primary/50',
            )}
            style={{ paddingLeft: 8 + depth * 14 }}
            draggable={!readOnly && renaming !== node.id}
            onDragStart={(e) => {
              e.dataTransfer.setData(DND_TYPE, node.id)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragOver={(e) => {
              if (readOnly || !e.dataTransfer.types.includes(DND_TYPE)) return
              e.preventDefault()
              setDrop(position(e))
            }}
            onDragLeave={() => setDrop(null)}
            onDrop={(e) => {
              e.preventDefault()
              const id = e.dataTransfer.getData(DND_TYPE)
              const pos = position(e)
              setDrop(null)
              if (id && moveNode(doc, id, node.id, pos) && pos === 'inside') toggle(node.id, true)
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
            {renaming === node.id ? (
              <RenameInput node={node} onDone={() => setRenaming(null)} />
            ) : (
              <span className={cn('sd-tree-title truncate', !node.title && 'text-muted-foreground')}>{label}</span>
            )}
          </div>
  )
  return (
    <li role="treeitem" aria-expanded={isFolder ? isOpen : undefined} aria-selected={current === node.id}>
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
                  if (current === node.id) open(null)
                }}
              >
                {t('tree.moveToTrash')}
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {owner && <ShareDialog open={sharing} onClose={() => setSharing(false)} node={node} />}
      {kids.length > 0 && (
        <ul role="group">
          {kids.map((k) => (
            <TreeItem key={k.id} node={k} depth={depth + 1} />
          ))}
        </ul>
      )}
    </li>
  )
}

export function TreeView() {
  const t = useT()
  const { doc, tree } = useWorkspace()
  const roots = children(tree, '')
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
        <ul role="tree" aria-label={t('tree.label')} data-region="tree" className="px-1">
          {roots.map((n) => (
            <TreeItem key={n.id} node={n} depth={0} />
          ))}
        </ul>
      )}
    </div>
  )
}
