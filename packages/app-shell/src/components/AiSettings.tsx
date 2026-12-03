// 設定「這台裝置 › AI」：生成模型（OpenAI／Anthropic 相容）和決策模型（Jev）的連線。
// 設定和 key 都只存在這台裝置；key 交給 Host 保管，介面只知道「有沒有存」。規格見 docs/settings-and-ai-spec.md §2。
import type { AiSlot } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { Input } from '@share-doc/ui-kit/components/input'
import { CircleCheck, CircleX, KeyRound, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react'
import { decideChoice, decisionModels, generate, generativeModels } from '../ai/client'
import { DEFAULT_BASE_URL, GENERATIVE_PROTOCOLS } from '../ai/protocols'
import { defaultGenerative, useAiSettings } from '../ai/settings'
import { useHost } from '../host-context'
import { SettingsTabs } from './SettingsTabs'
import { sectionDef } from '../settings-nav'

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-sm">{label}</span>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  )
}

/** 這台裝置有沒有存這一組的 key。 */
export function useAiKey(slot: AiSlot) {
  const { host } = useHost()
  const [has, setHas] = useState<boolean | null>(null)
  const refresh = useCallback(() => void host.aiHasKey(slot).then(setHas, () => setHas(false)), [host, slot])
  useEffect(refresh, [refresh])
  return { has, refresh }
}

/** API key：只能寫入或刪掉，存了之後看不到內容。 */
function KeyField({ slot, optional }: { slot: AiSlot; optional?: boolean }) {
  const t = useT()
  const { host } = useHost()
  const { has, refresh } = useAiKey(slot)
  const [value, setValue] = useState('')
  const save = async (key: string | null) => {
    await host.aiSetKey(slot, key)
    setValue('')
    refresh()
  }
  return (
    <Field label={t('ai.apiKey')} hint={host.platform === 'web' ? t('ai.keyStoredWeb') : t('ai.keyStoredDesktop')}>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (value.trim()) void save(value)
        }}
      >
        <Input
          className="h-8 flex-1"
          type="password"
          autoComplete="off"
          value={value}
          placeholder={has ? t('ai.keySaved') : optional ? t('ai.keyOptional') : t('ai.keyPlaceholder')}
          onChange={(e) => setValue(e.target.value)}
          data-testid={`ai-${slot}-key`}
        />
        <Button size="sm" variant="outline" type="submit" disabled={!value.trim()} data-testid={`ai-${slot}-key-save`}>
          <KeyRound />
          {t('common.save')}
        </Button>
        {has && (
          <Button size="icon-sm" variant="ghost" type="button" aria-label={t('ai.keyDelete')} onClick={() => void save(null)} data-testid={`ai-${slot}-key-delete`}>
            <Trash2 />
          </Button>
        )}
      </form>
      {has !== null && (
        <span className="text-xs text-muted-foreground" data-testid={`ai-${slot}-key-status`} data-saved={has}>
          {has ? t('ai.keySavedStatus') : t('ai.keyNotSaved')}
        </span>
      )}
    </Field>
  )
}

/** 模型：可以手動輸入，也可以從端點抓清單來選。 */
function ModelField({ slot, value, onChange, load, hint }: { slot: AiSlot; value: string; onChange: (v: string) => void; load: () => Promise<string[]>; hint?: string }) {
  const t = useT()
  const listId = useId()
  const [models, setModels] = useState<string[]>([])
  const [state, setState] = useState<{ busy: boolean; error: string }>({ busy: false, error: '' })
  return (
    <Field label={t('ai.model')} hint={state.error ? <span className="text-destructive">{state.error}</span> : hint}>
      <div className="flex gap-2">
        <Input className="h-8 flex-1" list={listId} value={value} onChange={(e) => onChange(e.target.value)} placeholder={t('ai.modelPlaceholder')} data-testid={`ai-${slot}-model`} />
        <datalist id={listId}>
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        <Button
          size="sm"
          variant="outline"
          type="button"
          disabled={state.busy}
          onClick={() => {
            setState({ busy: true, error: '' })
            void load().then(
              (m) => {
                setModels(m)
                setState({ busy: false, error: m.length ? '' : t('ai.noModels') })
              },
              (e) => setState({ busy: false, error: message(e) }),
            )
          }}
          data-testid={`ai-${slot}-models`}
        >
          {state.busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          {models.length ? t('ai.modelsLoaded', { count: models.length }) : t('ai.loadModels')}
        </Button>
      </div>
    </Field>
  )
}

/** 測試連線：成功顯示結果，失敗顯示端點回的錯誤。 */
function TestButton({ slot, run }: { slot: AiSlot; run: () => Promise<string> }) {
  const t = useT()
  const [state, setState] = useState<{ busy: boolean; ok?: boolean; text?: string }>({ busy: false })
  return (
    <div className="flex flex-col gap-1.5">
      <Button
        size="sm"
        variant="secondary"
        className="self-start"
        disabled={state.busy}
        onClick={() => {
          setState({ busy: true })
          void run().then(
            (text) => setState({ busy: false, ok: true, text }),
            (e) => setState({ busy: false, ok: false, text: message(e) }),
          )
        }}
        data-testid={`ai-${slot}-test`}
      >
        {state.busy && <Loader2 className="animate-spin" />}
        {t('ai.test')}
      </Button>
      {state.ok !== undefined && (
        <p className={`flex items-start gap-1.5 text-xs ${state.ok ? 'text-green-700 dark:text-green-400' : 'text-destructive'}`} data-testid={`ai-${slot}-test-result`} data-ok={state.ok}>
          {state.ok ? <CircleCheck className="mt-px size-3.5 shrink-0" /> : <CircleX className="mt-px size-3.5 shrink-0" />}
          <span className="min-w-0 break-words">{state.text}</span>
        </p>
      )}
    </div>
  )
}

function GenerativePanel() {
  const t = useT()
  const { host } = useHost()
  const settings = useAiSettings()
  const conn = defaultGenerative(settings)
  return (
    <div className="flex flex-col gap-4" data-testid="ai-generative">
      <p className="text-xs text-muted-foreground">{t('ai.generativeHint')}</p>
      <Field label={t('ai.protocol')}>
        <div className="flex gap-1" role="radiogroup" aria-label={t('ai.protocol')}>
          {GENERATIVE_PROTOCOLS.map((p) => (
            <Button
              key={p}
              type="button"
              size="sm"
              variant={conn.protocol === p ? 'secondary' : 'ghost'}
              role="radio"
              aria-checked={conn.protocol === p}
              onClick={() => settings.setGenerative({ protocol: p })}
              data-testid={`ai-protocol-${p}`}
            >
              {t(`ai.protocols.${p}`)}
            </Button>
          ))}
        </div>
      </Field>
      <Field label={t('ai.baseUrl')} hint={t('ai.baseUrlHint', { url: DEFAULT_BASE_URL[conn.protocol] })}>
        <Input className="h-8" value={conn.baseUrl} onChange={(e) => settings.setGenerative({ baseUrl: e.target.value })} data-testid="ai-generative-base-url" />
      </Field>
      <KeyField slot="generative" optional />
      <ModelField slot="generative" value={conn.model} onChange={(model) => settings.setGenerative({ model })} load={() => generativeModels(host, conn)} />
      <TestButton slot="generative" run={async () => t('ai.testReply', { text: (await generate(host, conn, 'Reply with the single word: OK', 64)).trim() || '—' })} />
      {host.platform === 'web' && <p className="text-xs text-muted-foreground">{t('ai.corsHint')}</p>}
    </div>
  )
}

function DecisionPanel() {
  const t = useT()
  const { host } = useHost()
  const decision = useAiSettings((s) => s.decision)
  const setDecision = useAiSettings((s) => s.setDecision)
  return (
    <div className="flex flex-col gap-4" data-testid="ai-decision">
      <p className="text-xs text-muted-foreground">{t('ai.decisionHint')}</p>
      <Field label={t('ai.provider')}>
        <span className="text-sm text-muted-foreground">{t('ai.jev')}</span>
      </Field>
      <KeyField slot="decision" />
      <ModelField slot="decision" value={decision.model} onChange={(model) => setDecision({ model })} load={() => decisionModels(host, decision)} hint={t('ai.pinHint')} />
      <TestButton
        slot="decision"
        run={async () => {
          const a = await decideChoice(host, decision, {
            state: 'Meeting notes: we agreed on next quarter’s budget and assigned owners for the launch.',
            instructions: 'Which kind of note is this?',
            choices: { work: 'Work: meetings, projects, budgets', personal: 'Personal life: family, hobbies, travel' },
          })
          return t('ai.testDecision', { choice: a.choice, confidence: Math.round(a.confidence * 100), model: a.model || decision.model })
        }}
      />
      {host.platform === 'web' && <p className="text-xs text-muted-foreground">{t('ai.corsHintDecision')}</p>}
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">{t('ai.advanced')}</summary>
        <div className="pt-2">
          <Field label={t('ai.baseUrl')} hint={t('ai.baseUrlHint', { url: DEFAULT_BASE_URL.jev })}>
            <Input className="h-8" value={decision.baseUrl} onChange={(e) => setDecision({ baseUrl: e.target.value })} data-testid="ai-decision-base-url" />
          </Field>
        </div>
      </details>
    </div>
  )
}

export function AiSettings() {
  return <SettingsTabs tabs={sectionDef('ai').tabs}>{(tab) => (tab === 'generative' ? <GenerativePanel /> : <DecisionPanel />)}</SettingsTabs>
}
