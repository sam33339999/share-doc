import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Tooltip, TooltipContent, TooltipTrigger } from '@share-doc/ui-kit/components/tooltip'
import { Monitor, Moon, Settings, Sun } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useHost } from '../host-context'
import { useTheme, type ThemeMode } from '../theme'
import { APP_VERSION } from '../version'

const THEMES: { mode: ThemeMode; icon: typeof Sun }[] = [
  { mode: 'light', icon: Sun },
  { mode: 'dark', icon: Moon },
  { mode: 'system', icon: Monitor },
]

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-8 items-center justify-between gap-4 text-sm">
      <span>{label}</span>
      {children}
    </div>
  )
}

/** 側欄底部的齒輪按鈕 + 設定對話框（外觀、關於）。 */
export function SettingsButton() {
  const t = useT()
  const [open, setOpen] = useState(false)
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={t('settings.title')} onClick={() => setOpen(true)} data-testid="open-settings">
            <Settings />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{t('settings.title')}</TooltipContent>
      </Tooltip>
      <SettingsDialog open={open} onClose={() => setOpen(false)} />
    </>
  )
}

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const { host } = useHost()
  const { mode, setMode } = useTheme()
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="settings-dialog">
        <DialogHeader>
          <DialogTitle>{t('settings.title')}</DialogTitle>
          <DialogDescription className="sr-only">{t('settings.description')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-5">
          <Section title={t('settings.appearance')}>
            <Row label={t('theme.label')}>
              <div className="flex gap-1" role="radiogroup" aria-label={t('theme.label')}>
                {THEMES.map(({ mode: m, icon: Icon }) => (
                  <Button
                    key={m}
                    type="button"
                    size="sm"
                    variant={mode === m ? 'secondary' : 'ghost'}
                    role="radio"
                    aria-checked={mode === m}
                    onClick={() => setMode(m)}
                    data-testid={`settings-theme-${m}`}
                  >
                    <Icon />
                    {t(`theme.${m}`)}
                  </Button>
                ))}
              </div>
            </Row>
          </Section>
          <Section title={t('settings.about')}>
            <Row label={t('settings.version')}>
              <span className="font-mono text-muted-foreground select-text" data-testid="app-version">
                v{APP_VERSION}
              </span>
            </Row>
            <Row label={t('settings.platform')}>
              <span className="text-muted-foreground" data-testid="app-platform">
                {t(`settings.platforms.${host.platform}`)}
              </span>
            </Row>
          </Section>
        </div>
      </DialogContent>
    </Dialog>
  )
}
