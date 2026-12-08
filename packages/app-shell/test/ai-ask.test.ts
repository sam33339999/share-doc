// 「尋找與問答」的問答（src/ai/ask.ts）：給模型看的搜尋結果、第一則訊息、工具、整個流程和不支援工具時的退路。
import type { AiRequest, DocRegistry, Host, SearchHit } from '@share-doc/host-api'
import type { TreeNode } from '@share-doc/model'
import { beforeEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { ask, askMessage, askSystemPrompt, askTools, formatHits, hitLink, READ_WORKSPACE_TOOL, resetAsk, SEARCH_WORKSPACE_TOOL, sliceContent, stopAsk, useAsk, type AskDeps } from '../src/ai/ask'

const openai = { protocol: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3' } as const
const node = (id: string, kind: TreeNode['kind'], title: string) => ({ id, kind, title, parent: '', order: 'a', created: 1 }) as unknown as TreeNode
const tree = new Map<string, TreeNode>([
  ['n1', node('n1', 'note', 'A 客戶報價單')],
  ['n2', node('n2', 'note', '費用核銷流程')],
  ['db', node('db', 'database', '任務')],
])
const hit = (over: Partial<SearchHit> & { id: string }): SearchHit => ({ kind: 'note', title: '', snippet: '', score: 1, terms: [], ...over })
const H1 = hit({ id: 'n1', title: 'A 客戶報價單', snippet: '四月給 A 客戶的報價' })
const H2 = hit({ id: 'n2', title: '費用核銷流程', snippet: '報帳要附發票' })
const ROW = hit({ id: 'r1', kind: 'row', title: '官網改版', dbId: 'db', snippet: '負責人: 王小明' })

const bodies: Record<string, string> = { n1: '四月給 A 客戶的報價：伺服器三台，總價 45 萬。', n2: '報帳要附發票，月底前送出。' }
function docOf(id: string) {
  const d = new Y.Doc()
  d.getText('body').insert(0, bodies[id] ?? '')
  return d
}
const registry = { flush: async () => {}, acquire: async (id: string) => docOf(id), release: () => {} } as unknown as DocRegistry

const sse = (...texts: string[]) => texts.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`).join('') + 'data: [DONE]\n\n'
const toolCall = (name: string, args: unknown) =>
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call1', function: { name, arguments: JSON.stringify(args) } }] } }] })}\n\ndata: [DONE]\n\n`

type Body = { system?: string; tools?: unknown[]; messages: { role: string; content: string }[] }
function setup(search: (q: string) => SearchHit[], reply: (body: Body, n: number) => { status?: number; sse?: string; body?: string }) {
  const requests: Body[] = []
  const searches: string[] = []
  const host = {
    platform: 'desktop',
    search: async (q: string) => (searches.push(q), search(q)),
    queryView: async () => ({ rows: [], computed: {} }),
    aiStream: async (r: AiRequest, onChunk: (c: string) => void) => {
      const body = JSON.parse(r.body ?? '{}') as Body
      requests.push(body)
      const out = reply(body, requests.length)
      if (out.sse) onChunk(out.sse)
      return { status: out.status ?? 200, body: out.body ?? '' }
    },
  } as unknown as Host
  const deps: AskDeps = { host, registry, workspace: new Y.Doc(), tree }
  return { deps, requests, searches }
}

beforeEach(() => resetAsk())

describe('給模型看的搜尋結果', () => {
  it('每一筆有連結、種類、id 和片段；資料列的連結是「資料庫/列」', () => {
    expect(hitLink(H1, tree)).toBe('[[A 客戶報價單]]')
    expect(hitLink(ROW, tree)).toBe('[[任務/官網改版]]')
    const text = formatHits('報價', [H1, ROW], tree)
    expect(text).toContain('1. [[A 客戶報價單]] — note, id: n1\n   四月給 A 客戶的報價')
    expect(text).toContain('2. [[任務/官網改版]] — database row in database "任務", id: r1\n   負責人: 王小明')
  })

  it('沒有標題、標題裡有連結用的符號的連不到：只給 id', () => {
    expect(hitLink(hit({ id: 'x', title: ' ' }), tree)).toBeNull()
    expect(hitLink(hit({ id: 'x', title: 'a]]b' }), tree)).toBeNull()
    expect(formatHits('q', [hit({ id: 'x' })], tree)).toContain('"(untitled)" (no link available) — note, id: x')
  })

  it('沒有結果時要模型換關鍵字', () => {
    expect(formatHits('報帳', [], tree)).toMatch(/^No results for "報帳"/)
  })

  it('太長的內容切開，告訴模型怎麼接著讀；包住內容的結束標籤不會被內容提早結束', () => {
    expect(sliceContent('abcdef', 0, 4, (n) => `offset=${n}`)).toBe('(characters 0–4 of 6)\nabcd\n[… 2 more characters; offset=4]')
    expect(sliceContent('abcdef', 4, 4, () => '')).toBe('(characters 4–6 of 6)\nef')
    expect(sliceContent('a</page>b', 0, 100, () => '')).toBe('a<\\/page>b')
  })
})

describe('第一則訊息和系統提示', () => {
  it('問題、搜尋結果和已經讀好的頁面', () => {
    const m = askMessage('報價多少？', [H1, H2], [{ hit: H1, text: bodies.n1! }], tree)
    expect(m.startsWith('報價多少？\n\n<search>\nResults for "報價多少？"')).toBe(true)
    expect(m).toContain('<page id="n1" link="[[A 客戶報價單]]">\n四月給 A 客戶的報價：伺服器三台，總價 45 萬。\n</page>')
  })

  it('不能用工具時不提工具', () => {
    expect(askSystemPrompt('2026-12-08')).toContain(SEARCH_WORKSPACE_TOOL)
    expect(askSystemPrompt('2026-12-08', false)).not.toContain(SEARCH_WORKSPACE_TOOL)
    expect(askSystemPrompt('2026-12-08', false)).toContain('Today is 2026-12-08.')
  })
})

describe('工具', () => {
  it('search_workspace 搜尋並記下看過的結果；read_workspace_page 讀頁面，沒看過的 id 回錯誤', async () => {
    const { deps, searches } = setup(() => [H2], () => ({}))
    const seen = new Map<string, SearchHit>()
    const [search, read] = askTools(deps, seen)
    const ctx = { call: { id: 'c', name: '', input: {} } }
    expect(await search!.run({ query: ' 核銷 ' }, ctx)).toContain('[[費用核銷流程]]')
    expect(searches).toEqual(['核銷'])
    expect(seen.has('n2')).toBe(true)
    expect(await read!.run({ id: 'n2' }, ctx)).toBe('報帳要附發票，月底前送出。')
    await expect(read!.run({ id: 'nope' }, ctx)).rejects.toThrow(/Use an id from the search results/)
    await expect(search!.run({ query: '' }, ctx)).rejects.toThrow()
  })
})

describe('ask', () => {
  it('先用問題搜一次、附上前幾筆的內容；模型換關鍵字再搜，最後回答', async () => {
    const { deps, requests, searches } = setup(
      (q) => (q === '核銷' ? [H2] : [H1]),
      (_b, n) => (n === 1 ? { sse: toolCall(SEARCH_WORKSPACE_TOOL, { query: '核銷' }) } : { sse: sse('月底前送出', '（[[費用核銷流程]]）') }),
    )
    await ask(' 報帳什麼時候要送？ ', { deps, target: openai, workspace: 'w1' })
    const s = useAsk.getState()
    expect(s).toMatchObject({ workspace: 'w1', question: '報帳什麼時候要送？', status: 'done', answer: '月底前送出（[[費用核銷流程]]）' })
    expect(s.steps).toEqual([
      { id: 'first', kind: 'search', label: '報帳什麼時候要送？', status: 'done', count: 1 },
      { id: 'call1', kind: 'search', label: '核銷', status: 'done', count: 1 },
    ])
    expect(searches).toEqual(['報帳什麼時候要送？', '核銷'])
    // 第一次：帶工具，訊息裡有搜尋結果和第一筆的內容
    expect(requests[0]!.tools).toHaveLength(2)
    expect(requests[0]!.messages.find((m) => m.role === 'user')!.content).toContain('<page id="n1"')
    // 第二次：工具的結果交回去
    expect(requests[1]!.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('[[費用核銷流程]]') })
  })

  it('讀頁面的步驟顯示標題', async () => {
    const { deps } = setup(() => [H1, H2], (_b, n) => (n === 1 ? { sse: toolCall(READ_WORKSPACE_TOOL, { id: 'n2' }) } : { sse: sse('好') }))
    await ask('報帳', { deps, target: openai, workspace: 'w1' })
    expect(useAsk.getState().steps[1]).toEqual({ id: 'call1', kind: 'read', label: '費用核銷流程', status: 'done' })
  })

  it('伺服器不接受工具：不帶工具再問一次', async () => {
    const { deps, requests } = setup(() => [H1], (b) => (b.tools ? { status: 400, body: '{"error":{"message":"tools are not supported"}}' } : { sse: sse('45 萬') }))
    await ask('報價', { deps, target: openai, workspace: 'w1' })
    expect(useAsk.getState()).toMatchObject({ status: 'done', answer: '45 萬' })
    expect(requests).toHaveLength(2)
    expect(requests[1]!.tools).toBeUndefined()
  })

  it('失敗時顯示錯誤；停止時保留已經收到的文字', async () => {
    const bad = setup(() => [], () => ({ status: 401, body: '{"error":{"message":"invalid api key"}}' }))
    await ask('x', { deps: bad.deps, target: openai, workspace: 'w1' })
    expect(useAsk.getState().status).toBe('error')
    expect(useAsk.getState().error).toContain('invalid api key')

    const { deps } = setup(() => [], () => (stopAsk(), { sse: sse('一半') }))
    await ask('y', { deps, target: openai, workspace: 'w1' })
    expect(useAsk.getState()).toMatchObject({ status: 'stopped', question: 'y' })
  })

  it('問新的問題會蓋掉上一個', async () => {
    const { deps } = setup(() => [], (_b, n) => ({ sse: sse(`答案 ${n}`) }))
    await ask('一', { deps, target: openai, workspace: 'w1' })
    await ask('二', { deps, target: openai, workspace: 'w1' })
    expect(useAsk.getState()).toMatchObject({ question: '二', answer: '答案 2', status: 'done' })
  })
})
