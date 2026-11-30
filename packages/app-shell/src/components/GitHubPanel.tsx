import type { GitHubConfig } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@share-doc/ui-kit/components/dialog'
import { Input } from '@share-doc/ui-kit/components/input'
import { Label } from '@share-doc/ui-kit/components/label'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useHost } from '../host-context'

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** 工作區的 GitHub 設定：repo、分支、token、自動推送；立即推送。 */
export function GitHubDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT()
  const { host, registry } = useHost()
  const [config, setConfig] = useState<GitHubConfig | null | undefined>(undefined)
  const [repo, setRepo] = useState('')
  const [branch, setBranch] = useState('')
  const [token, setToken] = useState('')
  const [autoPush, setAutoPush] = useState(false)
  const [busy, setBusy] = useState<'save' | 'push' | 'remove' | null>(null)

  const load = async () => {
    const c = await host.getGitHubConfig()
    setConfig(c)
    setRepo(c?.repo ?? '')
    setBranch(c?.branch ?? '')
    setAutoPush(c?.autoPush ?? false)
    setToken('')
  }
  // 每次打開對話框時重新讀設定
  useEffect(() => {
    if (open) void load()
  }, [open])

  const save = async () => {
    setBusy('save')
    try {
      await host.setGitHubConfig({ repo, branch, autoPush, token: token ? token : undefined })
      await load()
      toast.success(t('github.saved'))
    } catch (e) {
      toast.error(message(e))
    } finally {
      setBusy(null)
    }
  }

  const push = async () => {
    setBusy('push')
    try {
      await registry.flush() // 剛打的字先送進正本
      const r = await host.pushToGitHub()
      toast.success(r.changed ? t('github.pushed', { files: r.uploaded + r.removed, commit: r.commit.slice(0, 7) }) : t('github.upToDate'))
      await load()
    } catch (e) {
      toast.error(t('github.failed', { message: message(e) }))
      await load()
    } finally {
      setBusy(null)
    }
  }

  const remove = async () => {
    setBusy('remove')
    try {
      await host.setGitHubConfig(null)
      await load()
    } finally {
      setBusy(null)
    }
  }

  const dirty = !!config && (repo !== config.repo || branch !== config.branch || autoPush !== config.autoPush || !!token)
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="github-dialog">
        <DialogHeader>
          <DialogTitle>{t('github.title')}</DialogTitle>
          <DialogDescription>{t('github.description')}</DialogDescription>
        </DialogHeader>
        <form
          id="github-form"
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="gh-repo">{t('github.repo')}</Label>
            <Input id="gh-repo" value={repo} placeholder="owner/notes" onChange={(e) => setRepo(e.target.value)} data-testid="github-repo" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="gh-branch">{t('github.branch')}</Label>
            <Input id="gh-branch" value={branch} placeholder={t('github.defaultBranch')} onChange={(e) => setBranch(e.target.value)} data-testid="github-branch" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="gh-token">{t('github.token')}</Label>
            <Input
              id="gh-token"
              type="password"
              autoComplete="off"
              value={token}
              placeholder={config?.hasToken ? t('github.tokenSaved') : 'github_pat_…'}
              onChange={(e) => setToken(e.target.value)}
              data-testid="github-token"
            />
            <p className="text-xs text-muted-foreground">{t(host.platform === 'desktop' ? 'github.tokenHintDesktop' : 'github.tokenHintWeb')}</p>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={autoPush} onCheckedChange={(c) => setAutoPush(c === true)} data-testid="github-autopush" />
            {t('github.autoPush')}
          </label>
        </form>
        {config?.lastPush && (
          <p className="text-xs text-muted-foreground" data-testid="github-last-push">
            {t('github.lastPush', { at: new Date(config.lastPush.at).toLocaleString() })}{' '}
            <a className="underline" href={config.lastPush.url} target="_blank" rel="noreferrer">
              {config.lastPush.commit.slice(0, 7)}
            </a>
          </p>
        )}
        {config?.lastError && (
          <p className="text-xs text-destructive" data-testid="github-last-error">
            {config.lastError}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t('github.warning')}</p>
        <DialogFooter className="gap-2 sm:justify-between">
          <div>
            {config && (
              <Button type="button" variant="ghost" className="text-destructive" disabled={!!busy} onClick={() => void remove()} data-testid="github-remove">
                {t('github.remove')}
              </Button>
            )}
          </div>
          <div className="flex gap-2">
            <Button type="submit" form="github-form" variant={config && !dirty ? 'outline' : 'default'} disabled={!!busy || !repo.trim() || (!!config && !dirty)} data-testid="github-save">
              {t('common.save')}
            </Button>
            <Button type="button" disabled={!!busy || !config?.hasToken || dirty} onClick={() => void push()} data-testid="github-push">
              {busy === 'push' ? t('github.pushing') : t('github.push')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** 從 GitHub 匯入成新的工作區。 */
export function GitHubImportDialog({
  open,
  onClose,
  onImport,
}: {
  open: boolean
  onClose: () => void
  onImport: (input: { repo: string; branch?: string; token?: string }) => Promise<void>
}) {
  const t = useT()
  const [repo, setRepo] = useState('')
  const [branch, setBranch] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) {
      setRepo('')
      setBranch('')
      setToken('')
    }
  }, [open])
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-testid="github-import-dialog">
        <form
          className="flex flex-col gap-4"
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            try {
              await onImport({ repo, branch: branch || undefined, token: token || undefined })
              onClose()
            } catch (err) {
              toast.error(t('github.failed', { message: message(err) }))
            } finally {
              setBusy(false)
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('github.importTitle')}</DialogTitle>
            <DialogDescription>{t('github.importDescription')}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ghi-repo">{t('github.repo')}</Label>
            <Input id="ghi-repo" autoFocus value={repo} placeholder="owner/notes" onChange={(e) => setRepo(e.target.value)} data-testid="github-import-repo" />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ghi-branch">{t('github.branch')}</Label>
            <Input id="ghi-branch" value={branch} placeholder={t('github.defaultBranch')} onChange={(e) => setBranch(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ghi-token">{t('github.tokenOptional')}</Label>
            <Input id="ghi-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} data-testid="github-import-token" />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy || !repo.trim()} data-testid="github-import-submit">
              {busy ? t('github.importing') : t('github.import')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
