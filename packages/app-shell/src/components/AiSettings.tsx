// 設定「這台裝置 › AI」：生成模型（OpenAI／Anthropic 相容）、決策模型（供應商見 protocols.ts 的 DECISION）、網路搜尋（Exa／Tavily／SearXNG／DeepSeek）的連線，和 skill（SkillsSettings.tsx）。
// 設定和 key 都只存在這台裝置；key 交給 Host 保管，介面只知道「授權的來源、有沒有 key」。規格見 docs/settings-and-ai-spec.md §2。
import { searchSlot, type AiSlot } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@share-doc/ui-kit/components/alert-dialog'
import { Button } from '@share-doc/ui-kit/components/button'
import { Input } from '@share-doc/ui-kit/components/input'
import { Checkbox } from '@share-doc/ui-kit/components/checkbox'
import { CircleCheck, CircleX, KeyRound, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useId, useState, type ReactNode } from 'react'
import { toast } from 'sonner'
import { chatCount, deleteAllChats, useAiChat } from '../ai/chat'
import { decideChoice, decisionModels, generate, generativeModels, webSearch } from '../ai/client'
import { connectionState, useAiConnection } from '../ai/hooks'
import { DECISION, DECISION_PROVIDERS, DEFAULT_BASE_URL, GENERATIVE_PROTOCOLS } from '../ai/protocols'
import { openSettings } from '../settings-nav'
import { KEY_OPTIONAL, MAX_SEARCH_RESULTS, SEARCH_BASE_URL, SEARCH_ENGINES } from '../ai/search'
import { defaultGenerative, searchTarget, useAiSettings } from '../ai/settings'
import { useHost } from '../host-context'
import { SettingsTabs } from './SettingsTabs'
import { SkillsPanel } from './SkillsSettings'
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

/**
 * 連線和 API key：按「儲存連線」授權目前 Base URL 的來源（Host 只會把請求和 key 送到這個來源），key 有填就一起存。
 * 存了之後看不到 key 的內容。換了 Base URL 的來源要重新儲存；換到別的來源時舊的 key 不會跟過去。
 */
function ConnectionField({ slot, baseUrl, optional }: { slot: AiSlot; baseUrl: string; optional?: boolean }) {
  const t = useT()
  const { host } = useHost()
  const { conn, setConn } = useAiConnection(slot)
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const state = connectionState(conn, baseUrl)
  const save = async () => {
    setError('')
    try {
      setConn(await host.aiSaveConnection(slot, baseUrl, value.trim() || null))
      setValue('')
    } catch (e) {
      setError(message(e))
    }
  }
  const ready = state === 'ready' && !!conn?.hasKey
  return (
    <Field label={t('ai.apiKey')} hint={host.platform === 'web' ? t('ai.keyStoredWeb') : t('ai.keyStoredDesktop')}>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <Input
          className="h-8 flex-1"
          type="password"
          autoComplete="off"
          value={value}
          placeholder={state === 'ready' && conn?.hasKey ? t('ai.keySaved') : optional ? t('ai.keyOptional') : t('ai.keyPlaceholder')}
          onChange={(e) => setValue(e.target.value)}
          data-testid={`ai-${slot}-key`}
        />
        <Button size="sm" variant="outline" type="submit" disabled={!baseUrl.trim()} data-testid={`ai-${slot}-key-save`}>
          <KeyRound />
          {t('ai.saveConnection')}
        </Button>
        {conn && (
          <Button
            size="icon-sm"
            variant="ghost"
            type="button"
            aria-label={t('ai.keyDelete')}
            onClick={() => void host.aiForget(slot).then(() => setConn(null))}
            data-testid={`ai-${slot}-key-delete`}
          >
            <Trash2 />
          </Button>
        )}
      </form>
      {conn !== undefined && (
        <span
          className={`text-xs ${state === 'stale' ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}`}
          data-testid={`ai-${slot}-key-status`}
          data-saved={ready}
          data-state={state}
        >
          {state === 'none'
            ? t('ai.connNone')
            : state === 'stale'
              ? t('ai.connStale', { origin: conn!.origin })
              : conn!.hasKey
                ? t('ai.connReady', { origin: conn!.origin })
                : t('ai.connReadyNoKey', { origin: conn!.origin })}
        </span>
      )}
      {error && <span className="text-xs text-destructive">{error}</span>}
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
      <ConnectionField slot="generative" baseUrl={conn.baseUrl} optional />
      <ModelField slot="generative" value={conn.model} onChange={(model) => settings.setGenerative({ model })} load={() => generativeModels(host, conn)} />
      <TestButton slot="generative" run={async () => t('ai.testReply', { text: (await generate(host, conn, 'Reply with the single word: OK', 64)).trim() || '—' })} />
      {host.platform === 'web' && <p className="text-xs text-muted-foreground">{t('ai.corsHint')}</p>}
      <ChatsField />
    </div>
  )
}

/** 這台裝置存了幾段 AI 對話，和「刪除全部對話」（要確認）。 */
function ChatsField() {
  const t = useT()
  const [count, setCount] = useState<number | null>(null)
  const [confirm, setConfirm] = useState(false)
  // 對話有變（送出、刪除、別的視窗寫入後重讀）就重新數
  const convs = useAiChat((s) => s.convs)
  useEffect(() => {
    let alive = true
    void chatCount().then((n) => alive && setCount(n), () => {})
    return () => {
      alive = false
    }
  }, [convs])
  return (
    <div className="flex flex-col gap-2 border-t pt-4" data-testid="ai-chats">
      <span className="text-sm">{t('ai.chats.title')}</span>
      <p className="text-xs text-muted-foreground" data-testid="ai-chats-count" data-count={count ?? ''}>
        {t('ai.chats.count', { count: count ?? 0 })}
      </p>
      <div>
        <Button size="sm" variant="outline" disabled={!count} onClick={() => setConfirm(true)} data-testid="ai-chats-delete-all">
          <Trash2 />
          {t('ai.chats.deleteAll')}
        </Button>
      </div>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('ai.chats.deleteAllTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('ai.chats.deleteAllConfirm', { count: count ?? 0 })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid="ai-chats-delete-all-confirm"
              onClick={() =>
                void deleteAllChats().then(
                  (n) => {
                    setCount(0)
                    toast.success(t('ai.chats.deletedAll', { count: n }))
                  },
                  (e) => toast.error(message(e)),
                )
              }
            >
              {t('ai.chats.deleteAll')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
      <p className="text-xs text-muted-foreground">
        {t('ai.decisionHint')}{' '}
        <button type="button" className="underline hover:text-foreground" onClick={() => openSettings('workspace', 'labels')} data-testid="ai-decision-open-classify">
          {t('ai.decisionOpenClassify')}
        </button>
      </p>
      <Field label={t('ai.provider')}>
        {DECISION_PROVIDERS.length > 1 ? (
          <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={t('ai.provider')}>
            {DECISION_PROVIDERS.map((p) => (
              <Button
                key={p}
                type="button"
                size="sm"
                variant={decision.provider === p ? 'default' : 'outline'}
                role="radio"
                aria-checked={decision.provider === p}
                onClick={() => setDecision({ provider: p })}
                data-testid={`ai-decision-provider-${p}`}
              >
                {t(`ai.decisionProviders.${p}`)}
              </Button>
            ))}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">{t(`ai.decisionProviders.${decision.provider}`)}</span>
        )}
      </Field>
      <Field label={t('ai.baseUrl')} hint={t('ai.baseUrlHint', { url: DECISION[decision.provider].defaultBaseUrl })}>
        <Input className="h-8" value={decision.baseUrl} onChange={(e) => setDecision({ baseUrl: e.target.value })} data-testid="ai-decision-base-url" />
      </Field>
      <ConnectionField slot="decision" baseUrl={decision.baseUrl} />
      <ModelField slot="decision" value={decision.model} onChange={(model) => setDecision({ model })} load={() => decisionModels(host, decision)} hint={t(`ai.decisionModelHints.${decision.provider}`)} />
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
    </div>
  )
}

/** 網路搜尋：讓 AI 對話可以呼叫 `web_search` 工具。每個引擎各自記住 Base URL 和 key。 */
function SearchPanel() {
  const t = useT()
  const { host } = useHost()
  const search = useAiSettings((s) => s.search)
  const setSearch = useAiSettings((s) => s.setSearch)
  const target = searchTarget({ search })
  const slot = searchSlot(search.engine)
  const switchId = useId()
  return (
    <div className="flex flex-col gap-4" data-testid="ai-search-settings">
      <p className="text-xs text-muted-foreground">{t('ai.search.hint')}</p>
      <div className="flex items-start gap-3">
        <Checkbox id={switchId} className="mt-0.5" checked={search.enabled} onCheckedChange={(v) => setSearch({ enabled: v === true })} data-testid="ai-search-enabled" />
        <label htmlFor={switchId} className="flex flex-col gap-0.5">
          <span className="text-sm">{t('ai.search.enable')}</span>
          <span className="text-xs text-muted-foreground">{t('ai.search.enableHint')}</span>
        </label>
      </div>
      <Field label={t('ai.search.engine')} hint={t(`ai.search.engineHints.${search.engine}`)}>
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={t('ai.search.engine')}>
          {SEARCH_ENGINES.map((e) => (
            <Button
              key={e}
              type="button"
              size="sm"
              variant={search.engine === e ? 'secondary' : 'ghost'}
              role="radio"
              aria-checked={search.engine === e}
              onClick={() => setSearch({ engine: e })}
              data-testid={`ai-search-engine-${e}`}
            >
              {t(`ai.search.engines.${e}`)}
            </Button>
          ))}
        </div>
      </Field>
      <Field label={t('ai.baseUrl')} hint={t('ai.baseUrlHint', { url: SEARCH_BASE_URL[search.engine] })}>
        <Input className="h-8" value={target.baseUrl} onChange={(e) => setSearch({ baseUrl: e.target.value })} data-testid="ai-search-base-url" />
      </Field>
      <ConnectionField key={slot} slot={slot} baseUrl={target.baseUrl} optional={KEY_OPTIONAL[search.engine]} />
      <Field label={t('ai.search.maxResults')} hint={t('ai.search.maxResultsHint', { max: MAX_SEARCH_RESULTS })}>
        <Input
          className="h-8 w-24"
          type="number"
          min={1}
          max={MAX_SEARCH_RESULTS}
          value={search.maxResults}
          onChange={(e) => e.target.value && setSearch({ maxResults: Number(e.target.value) })}
          data-testid="ai-search-max-results"
        />
      </Field>
      <TestButton
        key={`test-${slot}`}
        slot={slot}
        run={async () => {
          const results = await webSearch(host, target, 'share-doc collaborative notes')
          return results.length ? t('ai.search.testOk', { count: results.length, title: results[0]!.title }) : t('ai.search.testEmpty')
        }}
      />
      {host.platform === 'web' && <p className="text-xs text-muted-foreground">{t('ai.search.corsHint')}</p>}
    </div>
  )
}

export function AiSettings() {
  return (
    <SettingsTabs tabs={sectionDef('ai').tabs}>
      {(tab) => (tab === 'generative' ? <GenerativePanel /> : tab === 'decision' ? <DecisionPanel /> : tab === 'skills' ? <SkillsPanel /> : <SearchPanel />)}
    </SettingsTabs>
  )
}
