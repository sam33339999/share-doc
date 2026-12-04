// 快捷鍵總覽：不在打字的時候按 `?`（或從指令面板、側欄的按鈕）打開。內容全部來自 shortcuts.ts 的 SHORTCUTS。
import { useT } from '@share-doc/i18n'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Fragment, useEffect } from 'react'
import { useCommand, useCommands } from '../commands'
import { isMac, isTyping, keyParts, matchShortcut, SHORTCUT_GROUPS, SHORTCUTS, shortcutText, type KeyNames, type ShortcutId } from '../shortcuts'
import { openPalette } from './CommandPalette'

export function openShortcuts(open = true) {
  if (open) useCommands.getState().setPaletteOpen(false)
  useCommands.getState().setShortcutsOpen(open)
}

function Keys({ keys, typed, names }: { keys: string; typed?: boolean; names: KeyNames }) {
  if (typed) return <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-xs">{keys}</kbd>
  const mac = isMac()
  return (
    <span className="inline-flex items-center gap-0.5">
      {keyParts(keys, mac, names).map((k, i) => (
        <kbd key={i} className="min-w-5 rounded border bg-muted px-1.5 py-0.5 text-center font-mono text-xs">
          {k}
        </kbd>
      ))}
    </span>
  )
}

export function ShortcutsDialog() {
  const t = useT()
  const open = useCommands((s) => s.shortcutsOpen)
  useCommand('shortcuts', () => openShortcuts())

  // `?`：在輸入框、編輯器裡是打字，不打開
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || isTyping(e.target) || !matchShortcut(e, 'shortcuts')) return
      e.preventDefault()
      openShortcuts(!useCommands.getState().shortcutsOpen)
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])

  const names: KeyNames = { click: t('shortcuts.keys.click'), middleClick: t('shortcuts.keys.middleClick'), space: t('shortcuts.keys.space') }
  const ids = Object.keys(SHORTCUTS) as ShortcutId[]

  return (
    <Dialog open={open} onOpenChange={(o) => openShortcuts(o)}>
      <DialogContent className="max-h-[85vh] overflow-auto sm:max-w-3xl" data-testid="shortcuts-dialog">
        <DialogHeader>
          <DialogTitle>{t('shortcuts.title')}</DialogTitle>
          <DialogDescription>
            {t('shortcuts.description')}{' '}
            <button className="underline underline-offset-2 hover:text-foreground" onClick={() => openPalette()} data-testid="shortcuts-open-palette">
              {t('shortcuts.openPalette', { key: shortcutText('palette') })}
            </button>
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
          {SHORTCUT_GROUPS.map((g) => (
            <section key={g} data-testid="shortcuts-group" data-group={g}>
              <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">{t(`shortcuts.groups.${g}`)}</h3>
              <dl className="space-y-1">
                {ids
                  .filter((id) => SHORTCUTS[id].group === g)
                  .map((id) => (
                    <div key={id} className="flex items-center justify-between gap-3 text-sm" data-testid="shortcut" data-shortcut={id}>
                      <dt>{t(`shortcuts.items.${id}`)}</dt>
                      <dd className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                        {SHORTCUTS[id].keys.map((k, i) => (
                          <Fragment key={k}>
                            {i > 0 && <span>{t('shortcuts.or')}</span>}
                            {Array.from({ length: SHORTCUTS[id].repeat ?? 1 }, (_, n) => (
                              <Keys key={n} keys={k} typed={SHORTCUTS[id].typed} names={names} />
                            ))}
                          </Fragment>
                        ))}
                      </dd>
                    </div>
                  ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
