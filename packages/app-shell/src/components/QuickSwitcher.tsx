import { useT } from '@share-doc/i18n'
import { ancestors, createNode, isInTrash } from '@share-doc/model'
import {
  Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from '@share-doc/ui-kit/components/command'
import { Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'
import { kindIcon } from './TreeView'

export function QuickSwitcher() {
  const t = useT()
  const { doc, tree } = useWorkspace()
  const { switcherOpen, setSwitcherOpen, open } = useNav()
  const [query, setQuery] = useState('')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'p' || e.key === 'o')) {
        e.preventDefault()
        setSwitcherOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setSwitcherOpen])

  useEffect(() => {
    if (switcherOpen) setQuery('')
  }, [switcherOpen])

  const items = [...tree.values()].filter((n) => n.kind !== 'folder' && !isInTrash(tree, n.id))
  const go = (id: string) => {
    open(id)
    setSwitcherOpen(false)
  }

  return (
    <CommandDialog open={switcherOpen} onOpenChange={setSwitcherOpen} title={t('switcher.title')}>
      <Command>
        <CommandInput placeholder={t('switcher.placeholder')} value={query} onValueChange={setQuery} data-testid="switcher-input" />
        <CommandList>
          <CommandEmpty>{t('switcher.empty')}</CommandEmpty>
          <CommandGroup>
            {items.map((n) => {
              const Icon = kindIcon(n.kind)
              const path = ancestors(tree, n.id).map((a) => a.title).join(' / ')
              const title = n.title || t('note.titlePlaceholder')
              return (
                <CommandItem key={n.id} value={`${title} ${path} ${n.id}`} onSelect={() => go(n.id)}>
                  <Icon />
                  <span className="truncate">{title}</span>
                  {path && <span className="ml-auto truncate text-xs text-muted-foreground">{path}</span>}
                </CommandItem>
              )
            })}
          </CommandGroup>
          {query.trim() && (
            <CommandGroup forceMount>
              <CommandItem value={`__create__ ${query}`} onSelect={() => go(createNode(doc, { kind: 'note', title: query.trim() }))}>
                <Plus />
                {t('switcher.create', { title: query.trim() })}
              </CommandItem>
            </CommandGroup>
          )}
        </CommandList>
      </Command>
    </CommandDialog>
  )
}
