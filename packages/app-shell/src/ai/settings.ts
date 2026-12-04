// AI 連線的設定（不含 key）：存在這台裝置（localStorage），不進工作區文件。key 由 Host 保管（見 host-api 的 ai.ts）。
//
// 生成模型存成「連線清單＋預設那一組」，介面目前只做一組；之後要加第二組（例如本機 Ollama 加一組雲端）不用搬資料。
import { create } from 'zustand'
import { DECISION, DEFAULT_BASE_URL, isDecisionProvider, SUGGESTED_MODEL, type DecisionProvider, type GenerativeProtocol } from './protocols'
import { DEFAULT_SEARCH_RESULTS, MAX_SEARCH_RESULTS, SEARCH_BASE_URL, SEARCH_ENGINES, type SearchEngine, type SearchTarget } from './search'

export interface GenerativeConnection {
  id: string
  protocol: GenerativeProtocol
  baseUrl: string
  model: string
}

export interface DecisionConnection {
  provider: DecisionProvider
  baseUrl: string
  model: string
}

/** 網路搜尋：AI 對話可以呼叫 `web_search` 工具。每個引擎各自記住 Base URL（key 也是各自一組），換來換去不用重填。 */
export interface SearchConfig {
  /** 讓 AI 對話可以搜尋網路（模型自己決定要不要搜）。 */
  enabled: boolean
  engine: SearchEngine
  baseUrls: Record<SearchEngine, string>
  /** 每次搜尋拿幾筆結果（1–20）。 */
  maxResults: number
}

export interface AiConfig {
  generative: { connections: GenerativeConnection[]; defaultId: string }
  decision: DecisionConnection
  search: SearchConfig
}

const KEY = 'sd:ai'

export function defaultAiConfig(): AiConfig {
  return {
    generative: { connections: [{ id: 'default', protocol: 'openai', baseUrl: DEFAULT_BASE_URL.openai, model: SUGGESTED_MODEL.openai }], defaultId: 'default' },
    decision: { provider: 'jev', baseUrl: DECISION.jev.defaultBaseUrl, model: DECISION.jev.suggestedModel },
    search: { enabled: false, engine: 'tavily', baseUrls: { ...SEARCH_BASE_URL }, maxResults: DEFAULT_SEARCH_RESULTS },
  }
}

const isEngine = (v: unknown): v is SearchEngine => (SEARCH_ENGINES as readonly unknown[]).includes(v)

function normalizeSearch(raw: unknown): SearchConfig {
  const d = defaultAiConfig().search
  const r = (raw ?? {}) as Partial<Record<keyof SearchConfig, unknown>>
  const urls = (r.baseUrls ?? {}) as Partial<Record<SearchEngine, unknown>>
  const n = typeof r.maxResults === 'number' && Number.isFinite(r.maxResults) ? Math.round(r.maxResults) : d.maxResults
  return {
    enabled: r.enabled === true,
    engine: isEngine(r.engine) ? r.engine : d.engine,
    baseUrls: Object.fromEntries(SEARCH_ENGINES.map((e) => [e, typeof urls[e] === 'string' ? (urls[e] as string) : d.baseUrls[e]])) as Record<SearchEngine, string>,
    maxResults: Math.max(1, Math.min(MAX_SEARCH_RESULTS, n)),
  }
}

/** 讀進來的設定（壞掉、缺欄位的補上預設值）。 */
export function normalizeAiConfig(raw: unknown): AiConfig {
  const d = defaultAiConfig()
  const r = (raw ?? {}) as { generative?: { connections?: unknown; defaultId?: unknown }; decision?: Partial<DecisionConnection>; search?: unknown }
  const conns = Array.isArray(r.generative?.connections)
    ? (r.generative.connections as Partial<GenerativeConnection>[])
        .filter((c) => c && typeof c.id === 'string' && (c.protocol === 'openai' || c.protocol === 'anthropic'))
        .map((c) => ({ id: c.id!, protocol: c.protocol!, baseUrl: String(c.baseUrl ?? DEFAULT_BASE_URL[c.protocol!]), model: String(c.model ?? '') }))
    : []
  const connections = conns.length ? conns : d.generative.connections
  const defaultId = connections.some((c) => c.id === r.generative?.defaultId) ? String(r.generative!.defaultId) : connections[0]!.id
  const provider = isDecisionProvider(r.decision?.provider) ? r.decision.provider : d.decision.provider
  return {
    generative: { connections, defaultId },
    decision: {
      provider,
      baseUrl: typeof r.decision?.baseUrl === 'string' && r.decision.baseUrl.trim() ? r.decision.baseUrl : DECISION[provider].defaultBaseUrl,
      model: typeof r.decision?.model === 'string' && r.decision.model.trim() ? r.decision.model : DECISION[provider].suggestedModel,
    },
    search: normalizeSearch(r.search),
  }
}

/** 換協定：Base URL、模型還是上一個協定的預設值（或空的）時，換成新協定的預設值；使用者自己改過的保留。 */
export function switchProtocol(c: GenerativeConnection, protocol: GenerativeProtocol): GenerativeConnection {
  if (c.protocol === protocol) return c
  const baseUrl = !c.baseUrl.trim() || c.baseUrl === DEFAULT_BASE_URL[c.protocol] ? DEFAULT_BASE_URL[protocol] : c.baseUrl
  const model = !c.model.trim() || c.model === SUGGESTED_MODEL[c.protocol] ? SUGGESTED_MODEL[protocol] : c.model
  return { ...c, protocol, baseUrl, model }
}

/** 換決策模型的供應商：Base URL、模型還是上一家的預設值（或空的）時，換成新一家的預設值；使用者自己改過的保留。 */
export function switchDecisionProvider(c: DecisionConnection, provider: DecisionProvider): DecisionConnection {
  const from = DECISION[c.provider]
  const to = DECISION[provider]
  return {
    provider,
    baseUrl: !c.baseUrl.trim() || c.baseUrl === from.defaultBaseUrl ? to.defaultBaseUrl : c.baseUrl,
    model: !c.model.trim() || c.model === from.suggestedModel ? to.suggestedModel : c.model,
  }
}

function load(): AiConfig {
  try {
    return normalizeAiConfig(JSON.parse((typeof localStorage !== 'undefined' && localStorage.getItem(KEY)) || 'null'))
  } catch {
    return defaultAiConfig()
  }
}

interface AiSettingsState extends AiConfig {
  /** 改預設的那組生成模型連線。 */
  setGenerative(patch: Partial<Omit<GenerativeConnection, 'id'>>): void
  /** 改決策模型的連線；換 `provider` 時還是預設值的 Base URL、模型會跟著換。 */
  setDecision(patch: Partial<DecisionConnection>): void
  /** 改搜尋的設定；`baseUrl` 改的是目前選的引擎的位址。 */
  setSearch(patch: Partial<Omit<SearchConfig, 'baseUrls'>> & { baseUrl?: string }): void
}

export const useAiSettings = create<AiSettingsState>((set, get) => {
  const save = (next: AiConfig) => {
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(next))
    set(next)
  }
  return {
    ...load(),
    setGenerative(patch) {
      const { generative, decision, search } = get()
      const connections = generative.connections.map((c) => {
        if (c.id !== generative.defaultId) return c
        const switched = patch.protocol ? switchProtocol(c, patch.protocol) : c
        const { protocol: _p, ...rest } = patch
        return { ...switched, ...rest }
      })
      save({ generative: { ...generative, connections }, decision, search })
    },
    setDecision(patch) {
      const { generative, decision, search } = get()
      const { provider, ...rest } = patch
      save({ generative, decision: { ...(provider ? switchDecisionProvider(decision, provider) : decision), ...rest }, search })
    },
    setSearch({ baseUrl, ...patch }) {
      const { generative, decision, search } = get()
      const next = { ...search, ...patch }
      if (baseUrl !== undefined) next.baseUrls = { ...search.baseUrls, [next.engine]: baseUrl }
      save({ generative, decision, search: normalizeSearch(next) })
    },
  }
})

/** 預設的那組生成模型連線。 */
export function defaultGenerative(c: Pick<AiConfig, 'generative'>): GenerativeConnection {
  return c.generative.connections.find((x) => x.id === c.generative.defaultId) ?? c.generative.connections[0]!
}

/** 目前選的搜尋引擎（引擎、位址、筆數）。 */
export function searchTarget(c: Pick<AiConfig, 'search'>): SearchTarget {
  return { engine: c.search.engine, baseUrl: c.search.baseUrls[c.search.engine], maxResults: c.search.maxResults }
}
