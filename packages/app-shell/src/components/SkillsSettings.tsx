// 設定「這台裝置 › AI › Skill」：安裝（zip、資料夾、單一個 SKILL.md）到這台裝置或這個工作區（同步）、暫停、開關、移除、
// 把這台裝置的 skill 搬到工作區。規格見 docs/ai-chat-spec.md §11。
import { useT } from '@share-doc/i18n'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@share-doc/ui-kit/components/alert-dialog'
import { Button } from '@share-doc/ui-kit/components/button'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { unzipSync } from 'fflate'
import { CloudUpload, FolderOpen, Loader2, Trash2, Upload } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useInstalledSkills } from '../ai/hooks'
import {
  installSharedSkills, installSkills, removeSkill, setSkillEnabled, shareSkill, skillsFromFiles, sourcesFromUploads, unshareSkill, useSkillPrefs, useSkills,
  type Skill, type SkillTarget, type SkillUpload,
} from '../ai/skills'
import { useHost } from '../host-context'
import { useWorkspaceDoc } from '../workspace-context'
import { useReadOnly } from './SyncPanel'

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function SkillsPanel() {
  const t = useT()
  const { host } = useHost()
  const { doc } = useWorkspaceDoc()
  const readOnly = useReadOnly()
  const { skills, pending, loaded, paused } = useInstalledSkills()
  const device = useSkills((s) => s.skills)
  const prefs = useSkillPrefs()
  const target: SkillTarget = readOnly ? 'device' : prefs.target
  const [busy, setBusy] = useState(false)
  /** 正在搬到工作區的 skill。 */
  const [sharing, setSharing] = useState<string | null>(null)
  /** 上一次安裝有哪些 SKILL.md 裝不了。 */
  const [problems, setProblems] = useState<string[]>([])
  const [removing, setRemoving] = useState<Skill | null>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const folderPicker = useRef<HTMLInputElement>(null)
  const pauseId = useId()
  const putBlob = (data: Uint8Array, mime: string) => host.putBlob(data, mime)

  const install = async (list: FileList | null) => {
    const files = Array.from(list ?? [])
    if (!files.length) return
    setBusy(true)
    setProblems([])
    try {
      const uploads: SkillUpload[] = await Promise.all(files.map(async (f) => ({ name: f.name, path: f.webkitRelativePath || undefined, data: new Uint8Array(await f.arrayBuffer()) })))
      const { skills: found, errors } = skillsFromFiles(sourcesFromUploads(uploads, (data) => unzipSync(data)))
      setProblems(errors.map((e) => t(`ai.skills.errors.${e.reason}`, { path: e.path })))
      if (!found.length) {
        if (!errors.length) toast.error(t('ai.skills.notFound'))
        return
      }
      const done = target === 'workspace' ? await installSharedSkills(doc, putBlob, found) : await installSkills(found)
      toast.success(t('ai.skills.installed', { names: done.map((s) => s.name).join('、') }))
    } catch (e) {
      toast.error(t('ai.skills.failed', { error: message(e) }))
    } finally {
      setBusy(false)
    }
  }

  const share = async (s: Skill) => {
    setSharing(s.id)
    try {
      if (await shareSkill(doc, putBlob, s.id)) toast.success(t('ai.skills.shared', { name: s.name }))
    } catch (e) {
      toast.error(t('ai.skills.failed', { error: message(e) }))
    } finally {
      setSharing(null)
    }
  }

  const empty = loaded && !skills.length && !pending.length
  return (
    <div className="flex flex-col gap-4" data-testid="ai-skills">
      <p className="text-xs text-muted-foreground">{t('ai.skills.hint')}</p>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-1" role="radiogroup" aria-label={t('ai.skills.target')}>
          <span className="mr-1 text-sm">{t('ai.skills.target')}</span>
          {(['device', 'workspace'] as const).map((x) => (
            <Button
              key={x}
              type="button"
              size="sm"
              variant={target === x ? 'secondary' : 'ghost'}
              role="radio"
              aria-checked={target === x}
              disabled={x === 'workspace' && readOnly}
              onClick={() => prefs.setTarget(x)}
              data-testid={`ai-skills-target-${x}`}
            >
              {t(x === 'device' ? 'ai.skills.targetDevice' : 'ai.skills.targetWorkspace')}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{readOnly ? t('ai.skills.targetReadOnly') : t(`ai.skills.targetHint.${target}`)}</p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => filePicker.current?.click()} data-testid="ai-skills-install">
            {busy ? <Loader2 className="animate-spin" /> : <Upload />}
            {busy ? t('ai.skills.installing') : t('ai.skills.install')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => folderPicker.current?.click()} data-testid="ai-skills-install-folder">
            <FolderOpen />
            {t('ai.skills.installFolder')}
          </Button>
          <input
            ref={filePicker}
            type="file"
            hidden
            multiple
            accept=".zip,.md,.markdown,application/zip,text/markdown"
            data-testid="ai-skills-file"
            onChange={(e) => {
              void install(e.target.files)
              e.target.value = ''
            }}
          />
          <input
            ref={(el) => {
              folderPicker.current = el
              // React 的型別沒有 webkitdirectory：直接設在元素上
              el?.setAttribute('webkitdirectory', '')
            }}
            type="file"
            hidden
            multiple
            data-testid="ai-skills-folder"
            onChange={(e) => {
              void install(e.target.files)
              e.target.value = ''
            }}
          />
        </div>
        <p className="text-xs text-muted-foreground">{t('ai.skills.installHint')}</p>
        {!!problems.length && (
          <ul role="alert" className="flex flex-col gap-0.5 text-xs text-destructive [overflow-wrap:anywhere]" data-testid="ai-skills-problems">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
      </div>
      {!empty && (
        <div className="flex items-start gap-3 border-t pt-4">
          <Checkbox id={pauseId} className="mt-0.5" checked={paused} onCheckedChange={(v) => prefs.setPaused(v === true)} data-testid="ai-skills-paused" />
          <label htmlFor={pauseId} className="flex flex-col gap-0.5">
            <span className="text-sm">{t('ai.skills.pause')}</span>
            <span className="text-xs text-muted-foreground">{t('ai.skills.pauseHint')}</span>
          </label>
        </div>
      )}
      {empty ? (
        <p className="text-sm text-muted-foreground" data-testid="ai-skills-empty">
          {t('ai.skills.empty')}
        </p>
      ) : (
        <ul className="flex flex-col divide-y rounded-md border" data-testid="ai-skills-list" data-paused={paused}>
          {skills.map((s) => (
            <li key={s.id} className="flex items-start gap-3 p-3" data-testid="ai-skill" data-skill={s.id} data-enabled={s.enabled} data-scope={s.shared ? 'workspace' : 'device'}>
              <Checkbox
                className="mt-0.5"
                checked={s.enabled}
                onCheckedChange={(v) => void setSkillEnabled(s, v === true).catch((e) => toast.error(message(e)))}
                aria-label={t('ai.skills.enable', { name: s.name })}
                title={t('ai.skills.enable', { name: s.name })}
                data-testid="ai-skill-enabled"
              />
              <div className={`flex min-w-0 flex-1 flex-col gap-0.5 ${paused || !s.enabled ? 'opacity-60' : ''}`}>
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium [overflow-wrap:anywhere]">{s.name}</span>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground" data-testid="ai-skill-scope">
                    {t(`ai.skills.scope.${s.shared ? 'workspace' : 'device'}`)}
                  </span>
                </span>
                <span className="line-clamp-3 text-xs text-muted-foreground [overflow-wrap:anywhere]" title={s.description}>
                  {s.description}
                </span>
                <span className="text-[11px] text-muted-foreground" data-testid="ai-skill-files" data-count={s.files.length}>
                  {s.files.length ? t('ai.skills.files', { count: s.files.length }) : t('ai.skills.noFiles')}
                  {s.skipped > 0 && ` · ${t('ai.skills.skipped', { count: s.skipped })}`}
                </span>
              </div>
              {!s.shared && !readOnly && (
                <Button size="icon-sm" variant="ghost" disabled={sharing !== null} onClick={() => void share(s)} title={t('ai.skills.share')} aria-label={t('ai.skills.share')} data-testid="ai-skill-share">
                  {sharing === s.id ? <Loader2 className="animate-spin" /> : <CloudUpload />}
                </Button>
              )}
              {(!s.shared || !readOnly) && (
                <Button size="icon-sm" variant="ghost" onClick={() => setRemoving(s)} title={t('ai.skills.remove')} aria-label={t('ai.skills.remove')} data-testid="ai-skill-remove">
                  <Trash2 />
                </Button>
              )}
            </li>
          ))}
          {pending.map((s) => (
            <li key={`pending:${s.id}`} className="flex items-center gap-3 p-3 text-xs text-muted-foreground" data-testid="ai-skill-pending" data-skill={s.id}>
              <Loader2 className="size-4 shrink-0 animate-spin" />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                {t('ai.skills.downloading', { name: s.name })}
                {device.some((d) => d.id === s.id) && ` ${t('ai.skills.shadowed')}`}
              </span>
              {!readOnly && (
                <Button size="icon-sm" variant="ghost" onClick={() => setRemoving({ ...s, body: '', files: [], enabled: true, shared: true })} title={t('ai.skills.remove')} aria-label={t('ai.skills.remove')}>
                  <Trash2 />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">{t('ai.skills.storage')}</p>
      <p className="text-xs text-muted-foreground">{t('ai.skills.noCommands')}</p>
      <AlertDialog open={!!removing} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('ai.skills.removeTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t(removing?.shared ? 'ai.skills.removeSharedConfirm' : 'ai.skills.removeConfirm', { name: removing?.name ?? '' })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid="ai-skill-remove-confirm"
              onClick={() => {
                const s = removing
                if (!s) return
                const done = () => toast.success(t('ai.skills.removed', { name: s.name }))
                if (s.shared) {
                  try {
                    unshareSkill(doc, s.id)
                    done()
                  } catch (e) {
                    toast.error(message(e))
                  }
                } else void removeSkill(s.id).then(done, (e) => toast.error(message(e)))
              }}
            >
              {t('ai.skills.remove')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
