// person 欄位：從整個 workspace 共用的人員清單選人；可以直接新增，在線的共編者會列成建議。
import { useT } from '@share-doc/i18n'
import { addPerson, personIds, setCell, type Person, type PropDef } from '@share-doc/model'
import {
  Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList,
} from '@share-doc/ui-kit/components/command'
import { Popover, PopoverContent, PopoverTrigger } from '@share-doc/ui-kit/components/popover'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { Check, UserPlus } from 'lucide-react'
import { useState } from 'react'
import { useDb } from './context'

/** 沒有設定顏色的人員：依 ID 固定挑一個顏色。 */
const FALLBACK = ['#e11d48', '#ea580c', '#ca8a04', '#16a34a', '#0891b2', '#2563eb', '#7c3aed', '#db2777']
export function personColor(p: Pick<Person, 'id' | 'color'>) {
  if (/^#[0-9a-f]{6}$/i.test(p.color)) return p.color
  let h = 0
  for (const c of p.id) h = (h * 31 + c.charCodeAt(0)) | 0
  return FALLBACK[Math.abs(h) % FALLBACK.length]!
}

export function PersonBadge({ person }: { person: Person }) {
  const initial = [...person.name.trim()][0]?.toUpperCase() ?? '?'
  return (
    <span className="inline-flex max-w-full items-center gap-1 truncate rounded-full bg-muted py-0.5 pr-2 pl-0.5 text-xs" data-testid="person-badge">
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] text-white" style={{ backgroundColor: personColor(person) }}>
        {initial}
      </span>
      <span className="truncate" data-testid="person-name">{person.name}</span>
    </span>
  )
}

export function PersonEditor({ prop, rowId, value }: { prop: PropDef; rowId: string; value: unknown }) {
  const t = useT()
  const { doc, people, workspace, onlineNames } = useDb()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const ids = personIds(value, people)
  const toggle = (id: string) => setCell(doc, rowId, prop.id, ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])
  const known = new Set(people.map((p) => p.name.trim().toLocaleLowerCase()))
  // 在線的共編者：還不在清單裡的才列成建議，選了才加進清單
  const suggestions = open ? onlineNames().filter((n) => n.trim() && !known.has(n.trim().toLocaleLowerCase())) : []
  const q = query.trim()
  const exact = known.has(q.toLocaleLowerCase())
  const addAndSelect = (name: string) => {
    const id = addPerson(workspace, name)
    if (!ids.includes(id)) setCell(doc, rowId, prop.id, [...ids, id])
    setQuery('')
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="flex min-h-8 w-full flex-wrap items-center gap-1 px-2 py-1 text-left" data-testid={`cell-${prop.id}`}>
          {ids.map((id) => (
            <PersonBadge key={id} person={people.find((p) => p.id === id)!} />
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-0" align="start">
        <Command>
          <CommandInput placeholder={t('database.searchPeople')} value={query} onValueChange={setQuery} data-testid="person-search" />
          <CommandList>
            <CommandEmpty>{t('database.noPeople')}</CommandEmpty>
            {people.length > 0 && (
              <CommandGroup>
                {people.map((p) => (
                  <CommandItem key={p.id} value={`${p.name} ${p.id}`} onSelect={() => toggle(p.id)} data-testid="person-option">
                    <Check className={cn('size-4', !ids.includes(p.id) && 'opacity-0')} />
                    <PersonBadge person={p} />
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {suggestions.length > 0 && (
              <CommandGroup heading={t('database.onlineNow')}>
                {suggestions.map((n) => (
                  <CommandItem key={n} value={`__online__${n}`} onSelect={() => addAndSelect(n)} data-testid="person-online">
                    <UserPlus className="size-4" />
                    {n}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {q && !exact && (
              <CommandGroup forceMount>
                <CommandItem value={`__create__${q}`} onSelect={() => addAndSelect(q)} data-testid="person-create">
                  <UserPlus className="size-4" />
                  {t('database.addPerson', { name: q })}
                </CommandItem>
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
