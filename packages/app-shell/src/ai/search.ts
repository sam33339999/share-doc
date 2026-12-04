// 網路搜尋引擎的請求格式和回應解析（純函式，不碰 Host），給 AI 對話的 `web_search` 工具用。規格見 docs/settings-and-ai-spec.md §2.4。
//
// - Exa：`POST {base}/search`，`x-api-key`。`{ query, numResults, contents: { highlights: true } }` → `results[].title/url/publishedDate/highlights/text`。
// - Tavily：`POST {base}/search`，`Authorization: Bearer`。`{ query, max_results }` → `results[].title/url/content/published_date`。
// - SearXNG（自架）：`GET {base}/search?q=…&format=json`（實例要在 settings.yml 開 `json` 格式）→ `results[].title/url/content/publishedDate`。
//   通常不需要 key；有填的話用 `Authorization: Bearer`（放在有驗證的反向代理後面時）。
// - DeepSeek Search：`POST {base}/v1/tools/search`，`Authorization: Bearer`。`{ query, count }`（query 最多 128 字）
//   → `results[].title/url/summary/snippet/date`。
import { searchSlot, type AiRequest, type SearchEngine } from '@share-doc/host-api'
import { joinUrl } from './protocols'

export { SEARCH_ENGINES, type SearchEngine } from '@share-doc/host-api'

export const SEARCH_BASE_URL: Record<SearchEngine, string> = {
  exa: 'https://api.exa.ai',
  tavily: 'https://api.tavily.com',
  searxng: 'http://localhost:8080',
  deepseek: 'https://api.deepseek.com',
}

/** 不需要 key 的引擎（自架的 SearXNG）。 */
export const KEY_OPTIONAL: Record<SearchEngine, boolean> = { exa: false, tavily: false, searxng: true, deepseek: false }

export const DEFAULT_SEARCH_RESULTS = 5
export const MAX_SEARCH_RESULTS = 20
/** DeepSeek Search 的 query 上限。 */
const DEEPSEEK_MAX_QUERY = 128

export interface SearchTarget {
  engine: SearchEngine
  baseUrl: string
  /** 每次搜尋拿幾筆結果。 */
  maxResults: number
}

export interface SearchResult {
  title: string
  url: string
  /** 給模型看的內容（摘要、重點段落）。 */
  snippet: string
  /** 發布日期（引擎有給才有）。 */
  date?: string
}

const clampResults = (n: number) => Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.round(Number.isFinite(n) ? n : DEFAULT_SEARCH_RESULTS)))

export function searchRequest(t: SearchTarget, query: string): AiRequest {
  const q = query.trim()
  const n = clampResults(t.maxResults)
  const slot = searchSlot(t.engine)
  switch (t.engine) {
    case 'exa':
      return {
        slot,
        url: joinUrl(t.baseUrl, 'search'),
        method: 'POST',
        auth: 'x-api-key',
        body: JSON.stringify({ query: q, numResults: n, type: 'auto', contents: { highlights: true } }),
        timeoutMs: 30_000,
      }
    case 'tavily':
      return {
        slot,
        url: joinUrl(t.baseUrl, 'search'),
        method: 'POST',
        auth: 'bearer',
        body: JSON.stringify({ query: q, max_results: n, search_depth: 'basic', include_published_date: true }),
        timeoutMs: 30_000,
      }
    case 'searxng': {
      const params = new URLSearchParams({ q, format: 'json' })
      return { slot, url: `${joinUrl(t.baseUrl, 'search')}?${params}`, method: 'GET', auth: 'bearer', headers: { accept: 'application/json' }, timeoutMs: 30_000 }
    }
    case 'deepseek':
      return {
        slot,
        url: joinUrl(t.baseUrl, 'v1/tools/search'),
        method: 'POST',
        auth: 'bearer',
        body: JSON.stringify({ query: Array.from(q).slice(0, DEEPSEEK_MAX_QUERY).join(''), count: n }),
        timeoutMs: 30_000,
      }
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** 每一筆給模型看的內容最多幾個字（太長的頁面全文會吃掉上下文）。 */
export const MAX_SNIPPET_CHARS = 1500

const clip = (s: string) => {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > MAX_SNIPPET_CHARS ? `${flat.slice(0, MAX_SNIPPET_CHARS)}…` : flat
}

/** 解析搜尋結果；看不懂的回應丟出錯誤。SearXNG 只取前 `limit` 筆（它不接受筆數參數）。 */
export function parseSearch(engine: SearchEngine, body: string, limit = MAX_SEARCH_RESULTS): SearchResult[] {
  let j: { results?: unknown }
  try {
    j = JSON.parse(body) as { results?: unknown }
  } catch {
    throw new Error(`看不懂搜尋引擎的回應：${body.slice(0, 200)}`)
  }
  if (!j || !Array.isArray(j.results)) throw new Error(`看不懂搜尋引擎的回應：${body.slice(0, 200)}`)
  const out: SearchResult[] = []
  for (const raw of j.results as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object') continue
    const url = str(raw.url)
    if (!url) continue
    let snippet = ''
    let date = ''
    switch (engine) {
      case 'exa': {
        const hl = Array.isArray(raw.highlights) ? (raw.highlights as unknown[]).map(str).filter(Boolean).join(' … ') : ''
        snippet = hl || str(raw.summary) || str(raw.text)
        date = str(raw.publishedDate)
        break
      }
      case 'tavily':
        snippet = str(raw.content) || str(raw.raw_content)
        date = str(raw.published_date)
        break
      case 'searxng':
        snippet = str(raw.content)
        date = str(raw.publishedDate)
        break
      case 'deepseek':
        snippet = str(raw.summary) || str(raw.snippet) || str(raw.content)
        date = str(raw.date)
        break
    }
    out.push({ title: str(raw.title) || url, url, snippet: clip(snippet), ...(date ? { date } : {}) })
    if (out.length >= limit) break
  }
  return out
}

/** 搜尋結果 → 交給模型的工具結果文字。 */
export function formatSearchResults(query: string, results: readonly SearchResult[]): string {
  if (!results.length) return `No results for "${query}".`
  return [
    `Web search results for "${query}":`,
    ...results.map((r, i) => [`[${i + 1}] ${r.title}`, `URL: ${r.url}`, ...(r.date ? [`Date: ${r.date}`] : []), ...(r.snippet ? [r.snippet] : [])].join('\n')),
  ].join('\n\n')
}
