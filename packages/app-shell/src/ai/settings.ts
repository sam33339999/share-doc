// AI 連線的設定（不含 key）：存在這台裝置（localStorage），不進工作區文件。key 由 Host 保管（見 host-api 的 ai.ts）。
//
// 生成模型存成「連線清單＋預設那一組」，介面目前只做一組；之後要加第二組（例如本機 Ollama 加一組雲端）不用搬資料。
import { create } from 'zustand'
import { DEFAULT_BASE_URL, SUGGESTED_MODEL, type GenerativeProtocol } from './protocols'

export interface GenerativeConnection {
  id: string
  protocol: GenerativeProtocol
  baseUrl: string
  model: string
}

export interface DecisionConnection {
  provider: 'jev'
  baseUrl: string
  model: string
}

export interface AiConfig {
  generative: { connections: GenerativeConnection[]; defaultId: string }
  decision: DecisionConnection
}

const KEY = 'sd:ai'

export function defaultAiConfig(): AiConfig {
  return {
    generative: { connections: [{ id: 'default', protocol: 'openai', baseUrl: DEFAULT_BASE_URL.openai, model: SUGGESTED_MODEL.openai }], defaultId: 'default' },
    decision: { provider: 'jev', baseUrl: DEFAULT_BASE_URL.jev, model: SUGGESTED_MODEL.jev },
  }
}

/** 讀進來的設定（壞掉、缺欄位的補上預設值）。 */
export function normalizeAiConfig(raw: unknown): AiConfig {
  const d = defaultAiConfig()
  const r = (raw ?? {}) as { generative?: { connections?: unknown; defaultId?: unknown }; decision?: Partial<DecisionConnection> }
  const conns = Array.isArray(r.generative?.connections)
    ? (r.generative.connections as Partial<GenerativeConnection>[])
        .filter((c) => c && typeof c.id === 'string' && (c.protocol === 'openai' || c.protocol === 'anthropic'))
        .map((c) => ({ id: c.id!, protocol: c.protocol!, baseUrl: String(c.baseUrl ?? DEFAULT_BASE_URL[c.protocol!]), model: String(c.model ?? '') }))
    : []
  const connections = conns.length ? conns : d.generative.connections
  const defaultId = connections.some((c) => c.id === r.generative?.defaultId) ? String(r.generative!.defaultId) : connections[0]!.id
  return {
    generative: { connections, defaultId },
    decision: {
      provider: 'jev',
      baseUrl: typeof r.decision?.baseUrl === 'string' && r.decision.baseUrl.trim() ? r.decision.baseUrl : d.decision.baseUrl,
      model: typeof r.decision?.model === 'string' && r.decision.model.trim() ? r.decision.model : d.decision.model,
    },
  }
}

/** 換協定：Base URL、模型還是上一個協定的預設值（或空的）時，換成新協定的預設值；使用者自己改過的保留。 */
export function switchProtocol(c: GenerativeConnection, protocol: GenerativeProtocol): GenerativeConnection {
  if (c.protocol === protocol) return c
  const baseUrl = !c.baseUrl.trim() || c.baseUrl === DEFAULT_BASE_URL[c.protocol] ? DEFAULT_BASE_URL[protocol] : c.baseUrl
  const model = !c.model.trim() || c.model === SUGGESTED_MODEL[c.protocol] ? SUGGESTED_MODEL[protocol] : c.model
  return { ...c, protocol, baseUrl, model }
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
  setDecision(patch: Partial<Omit<DecisionConnection, 'provider'>>): void
}

export const useAiSettings = create<AiSettingsState>((set, get) => {
  const save = (next: AiConfig) => {
    if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(next))
    set(next)
  }
  return {
    ...load(),
    setGenerative(patch) {
      const { generative, decision } = get()
      const connections = generative.connections.map((c) => {
        if (c.id !== generative.defaultId) return c
        const switched = patch.protocol ? switchProtocol(c, patch.protocol) : c
        const { protocol: _p, ...rest } = patch
        return { ...switched, ...rest }
      })
      save({ generative: { ...generative, connections }, decision })
    },
    setDecision(patch) {
      const { generative, decision } = get()
      save({ generative, decision: { ...decision, ...patch } })
    },
  }
})

/** 預設的那組生成模型連線。 */
export function defaultGenerative(c: Pick<AiConfig, 'generative'>): GenerativeConnection {
  return c.generative.connections.find((x) => x.id === c.generative.defaultId) ?? c.generative.connections[0]!
}
