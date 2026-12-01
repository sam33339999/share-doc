import { useT } from '@share-doc/i18n'
import { deleteForever, emptyTrash, readTree, restoreNode, trashRoots } from '@share-doc/model'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@share-doc/ui-kit/components/alert-dialog'
import { Button } from '@share-doc/ui-kit/components/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@share-doc/ui-kit/components/tooltip'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ChevronRight, RotateCcw, Trash2, X } from 'lucide-react'
import { useState } from 'react'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { useReadOnly } from './SyncPanel'
import { kindIcon } from './TreeView'

export function TrashSection() {
  const t = useT()
  const { doc, tree } = useWorkspace()
  const { current, open } = useNav()
  const [expanded, setExpanded] = useState(false)
  const [confirm, setConfirm] = useState<{ id: string; title: string } | 'all' | null>(null)
  const readOnly = useReadOnly()
  const items = trashRoots(tree)

  const doDelete = () => {
    if (confirm === 'all') emptyTrash(doc)
    else if (confirm) deleteForever(doc, confirm.id)
    if (current && !readTree(doc).has(current)) open(null)
    setConfirm(null)
  }

  return (
    <div className="border-t pt-1" data-region="trash">
      <button
        className="flex w-full items-center gap-1 rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-sidebar-accent"
        onClick={() => setExpanded((v) => !v)}
        data-testid="trash-toggle"
      >
        <ChevronRight className={cn('size-3.5 transition-transform', expanded && 'rotate-90')} />
        <Trash2 className="size-4" />
        <span className="flex-1 text-left">{t('trash.title')}</span>
        {items.length > 0 && <span className="text-xs">{items.length}</span>}
      </button>
      {expanded && (
        <div className="pb-1">
          {items.length === 0 ? (
            <p className="px-8 py-1 text-xs text-muted-foreground">{t('trash.empty')}</p>
          ) : (
            <>
              <ul>
                {items.map((n) => {
                  const Icon = kindIcon(n.kind)
                  return (
                    <li key={n.id} data-testid="trash-item" className="group flex h-7 items-center gap-1 rounded-md pr-1 pl-6 text-sm hover:bg-sidebar-accent">
                      <Icon className="size-4 shrink-0 text-muted-foreground" />
                      <button className="flex-1 truncate text-left" onClick={() => open(n.id)}>
                        {n.title || t('note.titlePlaceholder')}
                      </button>
                      {!readOnly && (
                      <>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button size="icon-xs" variant="ghost" aria-label={t('trash.restore')} onClick={() => restoreNode(doc, n.id)}>
                            <RotateCcw />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>{t('trash.restore')}</TooltipContent>
                      </Tooltip>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button size="icon-xs" variant="ghost" aria-label={t('trash.deleteForever')} onClick={() => setConfirm({ id: n.id, title: n.title })}>
                            <X />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent>{t('trash.deleteForever')}</TooltipContent>
                      </Tooltip>
                      </>
                      )}
                    </li>
                  )
                })}
              </ul>
              {!readOnly && (
                <Button variant="ghost" size="xs" className="ml-6 text-destructive" onClick={() => setConfirm('all')}>
                  {t('trash.emptyTrash')}
                </Button>
              )}
            </>
          )}
        </div>
      )}
      <AlertDialog open={confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm === 'all' ? t('trash.emptyTrash') : t('trash.deleteForever')}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === 'all' ? t('trash.confirmEmpty') : t('trash.confirmDelete', { title: confirm?.title ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={doDelete}>
              {t('trash.deleteForever')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
