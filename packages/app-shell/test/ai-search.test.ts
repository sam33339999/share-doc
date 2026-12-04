// 網路搜尋（docs/settings-and-ai-spec.md §2.4）：各家搜尋引擎的請求和解析、工具呼叫的請求格式和串流解析、工具呼叫的迴圈、設定。
import type { AiRequest, AiResponse, Host } from '@share-doc/host-api'
import { beforeEach, describe, expect, it } from 'vitest'
import { globalSlot, memoryChatStore, sendChat, setChatStore, useAiChat } from '../src/ai/chat'
import { chatWithTools, MAX_TOOL_ROUNDS, webSearch, type ToolHandler } from '../src/ai/client'
import { systemPrompt } from '../src/ai/context'
import { chatStreamRequest, createStreamParser, parseToolCalls, type ToolDef } from '../src/ai/protocols'
import { formatSearchResults, MAX_SNIPPET_CHARS, parseSearch, searchRequest } from '../src/ai/search'
import { defaultAiConfig, normalizeAiConfig, searchTarget } from '../src/ai/settings'

describe('搜尋引擎的請求', () => {
  it('Exa：POST /search、x-api-key、highlights', () => {
    const r = searchRequest({ engine: 'exa', baseUrl: 'https://api.exa.ai/', maxResults: 3 }, ' 台北 天氣 ')
    expect(r).toMatchObject({ slot: 'search-exa', url: 'https://api.exa.ai/search', method: 'POST', auth: 'x-api-key' })
    expect(JSON.parse(r.body!)).toEqual({ query: '台北 天氣', numResults: 3, type: 'auto', contents: { highlights: true } })
  })

  it('Tavily：POST /search、Bearer、max_results', () => {
    const r = searchRequest({ engine: 'tavily', baseUrl: 'https://api.tavily.com', maxResults: 5 }, 'q')
    expect(r).toMatchObject({ slot: 'search-tavily', url: 'https://api.tavily.com/search', method: 'POST', auth: 'bearer' })
    expect(JSON.parse(r.body!)).toMatchObject({ query: 'q', max_results: 5 })
  })

  it('SearXNG：GET /search?q=…&format=json（自架的路徑前綴保留）', () => {
    const r = searchRequest({ engine: 'searxng', baseUrl: 'https://search.example.com/sx/', maxResults: 5 }, 'a b&c')
    expect(r).toMatchObject({ slot: 'search-searxng', method: 'GET', auth: 'bearer' })
    expect(r.body).toBeUndefined()
    const u = new URL(r.url)
    expect(u.pathname).toBe('/sx/search')
    expect(u.searchParams.get('q')).toBe('a b&c')
    expect(u.searchParams.get('format')).toBe('json')
  })

  it('DeepSeek：POST /v1/tools/search、count；query 最多 128 字', () => {
    const r = searchRequest({ engine: 'deepseek', baseUrl: 'https://api.deepseek.com', maxResults: 50 }, '字'.repeat(200))
    expect(r).toMatchObject({ slot: 'search-deepseek', url: 'https://api.deepseek.com/v1/tools/search', auth: 'bearer' })
    const body = JSON.parse(r.body!)
    expect(Array.from(body.query as string)).toHaveLength(128)
    // 筆數夾在 1–20
    expect(body.count).toBe(20)
  })
})

describe('解析搜尋結果', () => {
  it('Exa：highlights 合起來，沒有就用 text', () => {
    const body = JSON.stringify({
      results: [
        { title: 'A', url: 'https://a.com', publishedDate: '2026-01-01', highlights: ['one', 'two'] },
        { title: '', url: 'https://b.com', text: 'body' },
        { title: 'no url' },
      ],
    })
    expect(parseSearch('exa', body)).toEqual([
      { title: 'A', url: 'https://a.com', snippet: 'one … two', date: '2026-01-01' },
      { title: 'https://b.com', url: 'https://b.com', snippet: 'body' },
    ])
  })

  it('Tavily、SearXNG、DeepSeek 的欄位；SearXNG 只取前 limit 筆', () => {
    expect(parseSearch('tavily', JSON.stringify({ answer: null, results: [{ title: 'T', url: 'https://t.com', content: 'c', published_date: null }] }))).toEqual([
      { title: 'T', url: 'https://t.com', snippet: 'c' },
    ])
    const sx = JSON.stringify({ results: [1, 2, 3].map((i) => ({ title: `S${i}`, url: `https://s${i}.com`, content: 'x', publishedDate: null })) })
    expect(parseSearch('searxng', sx, 2).map((r) => r.title)).toEqual(['S1', 'S2'])
    expect(parseSearch('deepseek', JSON.stringify({ results: [{ title: 'D', url: 'https://d.com', snippet: 's', summary: 'long summary', date: '2026-06-01T00:00:00+00:00' }] }))).toEqual([
      { title: 'D', url: 'https://d.com', snippet: 'long summary', date: '2026-06-01T00:00:00+00:00' },
    ])
  })

  it('太長的內容截掉；看不懂的回應丟出錯誤', () => {
    const [r] = parseSearch('tavily', JSON.stringify({ results: [{ title: 'T', url: 'https://t.com', content: 'x'.repeat(5000) }] }))
    expect(r!.snippet.length).toBe(MAX_SNIPPET_CHARS + 1)
    expect(() => parseSearch('exa', '<html>')).toThrow('看不懂')
    expect(() => parseSearch('exa', '{"error":"x"}')).toThrow('看不懂')
  })

  it('交給模型的文字：編號、網址、日期、內容；沒有結果也說', () => {
    const s = formatSearchResults('q', [{ title: 'A', url: 'https://a.com', snippet: 'aa', date: '2026-01-01' }])
    expect(s).toContain('[1] A\nURL: https://a.com\nDate: 2026-01-01\naa')
    expect(formatSearchResults('q', [])).toContain('No results')
  })

  it('webSearch：錯誤的狀態碼丟出訊息；空的關鍵字不送', async () => {
    const sent: AiRequest[] = []
    const host = {
      platform: 'desktop',
      aiRequest: async (req: AiRequest): Promise<AiResponse> => (sent.push(req), { status: 401, body: '{"error":"Unauthorized"}' }),
    } as unknown as Host
    const t = { engine: 'tavily', baseUrl: 'https://api.tavily.com', maxResults: 5 } as const
    await expect(webSearch(host, t, 'q')).rejects.toThrow('HTTP 401：Unauthorized')
    await expect(webSearch(host, t, ' ')).rejects.toThrow()
    expect(sent).toHaveLength(1)
  })
})

const tool: ToolDef = { name: 'web_search', description: 'Search', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }
const openai = { protocol: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'm' } as const
const anthropic = { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' } as const

describe('工具呼叫的請求', () => {
  const messages = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'web_search', input: { query: 'x' } }] },
    { role: 'tool', results: [{ id: 'c1', content: 'r1' }] },
  ] as const

  it('OpenAI：tools 是 function；助理的 tool_calls、role tool 的結果；最後一輪 tool_choice none', () => {
    const body = JSON.parse(chatStreamRequest(openai, { system: 's', messages, tools: [tool] }, false).body!)
    expect(body.tools).toEqual([{ type: 'function', function: { name: 'web_search', description: 'Search', parameters: tool.parameters } }])
    expect(body).not.toHaveProperty('tool_choice')
    expect(body.messages).toEqual([
      { role: 'system', content: 's' },
      { role: 'user', content: 'q' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"query":"x"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'r1' },
    ])
    expect(JSON.parse(chatStreamRequest(openai, { messages, tools: [tool], toolChoice: 'none' }, false).body!).tool_choice).toBe('none')
  })

  it('Anthropic：input_schema；tool_use 區塊、使用者訊息裡的 tool_result（空白的文字不送）', () => {
    const body = JSON.parse(
      chatStreamRequest(anthropic, { messages: [...messages.slice(0, 2), { role: 'tool', results: [{ id: 'c1', content: 'bad', isError: true }] }], tools: [tool], toolChoice: 'none' }, false).body!,
    )
    expect(body.tools).toEqual([{ name: 'web_search', description: 'Search', input_schema: tool.parameters }])
    expect(body.tool_choice).toEqual({ type: 'none' })
    expect(body.messages).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'web_search', input: { query: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'bad', is_error: true }] },
    ])
  })

  it('沒有工具時不送 tools', () => {
    expect(JSON.parse(chatStreamRequest(openai, { messages: [{ role: 'user', content: 'q' }] }, false).body!)).not.toHaveProperty('tools')
    expect(JSON.parse(chatStreamRequest(anthropic, { messages: [{ role: 'user', content: 'q' }], tools: [] }, false).body!)).not.toHaveProperty('tools')
  })
})

describe('串流裡的工具呼叫', () => {
  it('OpenAI：照 index 把名稱和參數片段拼起來', () => {
    const p = createStreamParser('openai')
    const d = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`
    const all = [
      d({ content: '我查一下。' }),
      d({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'web_search', arguments: '' } }] }),
      d({ tool_calls: [{ index: 0, function: { arguments: '{"que' } }] }),
      d({ tool_calls: [{ index: 0, function: { arguments: 'ry":"台北"}' } }] }),
      d({ tool_calls: [{ index: 1, id: 'call_b', function: { name: 'web_search', arguments: '{"query":"高雄"}' } }] }),
      d({}, 'tool_calls'),
      'data: [DONE]\n\n',
    ].join('')
    let text = ''
    for (let i = 0; i < all.length; i += 11) text += p.push(all.slice(i, i + 11)).text
    text += p.end().text
    expect(text).toBe('我查一下。')
    expect(p.toolCalls()).toEqual([
      { id: 'call_a', name: 'web_search', input: { query: '台北' } },
      { id: 'call_b', name: 'web_search', input: { query: '高雄' } },
    ])
  })

  it('Anthropic：tool_use 區塊和 input_json_delta；壞掉的參數當成空物件', () => {
    const p = createStreamParser('anthropic')
    const ev = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`
    p.push(
      [
        ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }),
        ev({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'web_search', input: {} } }),
        ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"query":' } }),
        ev({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"x"}' } }),
        ev({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_2', name: 'web_search', input: {} } }),
        ev({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"query' } }),
        ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      ].join(''),
    )
    expect(p.toolCalls()).toEqual([
      { id: 'toolu_1', name: 'web_search', input: { query: 'x' } },
      { id: 'toolu_2', name: 'web_search', input: {} },
    ])
  })

  it('不是串流的回應裡的工具呼叫', () => {
    expect(parseToolCalls('openai', JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'c', function: { name: 'web_search', arguments: '{"query":"q"}' } }] } }] }))).toEqual([
      { id: 'c', name: 'web_search', input: { query: 'q' } },
    ])
    expect(parseToolCalls('anthropic', JSON.stringify({ content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id: 't', name: 'web_search', input: { query: 'q' } }] }))).toEqual([
      { id: 't', name: 'web_search', input: { query: 'q' } },
    ])
  })
})

/** 假的生成模型：每次請求照順序回一段 SSE（OpenAI 格式），記下送出的 body。 */
function scripted(replies: string[]) {
  const bodies: Record<string, unknown>[] = []
  const host = {
    platform: 'desktop',
    aiStream: async (req: AiRequest, onChunk: (t: string) => void) => {
      bodies.push(JSON.parse(req.body!))
      onChunk(replies[bodies.length - 1] ?? replies.at(-1)!)
      return { status: 200, body: '' }
    },
  } as unknown as Host
  return { host, bodies }
}
const text = (t: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\ndata: [DONE]\n\n`
const callSearch = (id: string, query: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: 'web_search', arguments: JSON.stringify({ query }) } }] } }] })}\n\ndata: [DONE]\n\n`

describe('工具呼叫的迴圈', () => {
  it('模型呼叫工具 → 執行 → 結果交回去 → 回答；兩輪的文字之間空一行', async () => {
    const { host, bodies } = scripted([text('我查一下。') + callSearch('c1', '台北'), text('台北晴。')])
    const ran: unknown[] = []
    const handler: ToolHandler = { def: tool, run: async (input) => (ran.push(input), 'RESULT') }
    const events: string[] = []
    let out = ''
    const r = await chatWithTools(host, openai, { messages: [{ role: 'user', content: '天氣？' }] }, [handler], (t) => (out += t), (c, res) => events.push(res ? `done:${res.content}` : `start:${c.id}`))
    expect(r.aborted).toBe(false)
    expect(out).toBe('我查一下。\n\n台北晴。')
    expect(ran).toEqual([{ query: '台北' }])
    expect(events).toEqual(['start:c1', 'done:RESULT'])
    expect(bodies).toHaveLength(2)
    expect((bodies[1]!.messages as unknown[]).slice(-2)).toEqual([
      { role: 'assistant', content: '我查一下。', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"query":"台北"}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'RESULT' },
    ])
  })

  it('工具失敗、不認得的工具：錯誤交給模型；輪數到上限時要它直接回答', async () => {
    const { host, bodies } = scripted([callSearch('c', 'x')])
    const handler: ToolHandler = { def: tool, run: async () => Promise.reject(new Error('HTTP 401：bad key')) }
    const results: string[] = []
    await chatWithTools(host, openai, { messages: [{ role: 'user', content: 'q' }] }, [handler], () => {}, (_c, res) => res && results.push(res.content))
    expect(bodies).toHaveLength(MAX_TOOL_ROUNDS + 1)
    expect(bodies.at(-1)!.tool_choice).toBe('none')
    expect(bodies.slice(0, -1).every((b) => !('tool_choice' in b))).toBe(true)
    expect(results[0]).toBe('Error: HTTP 401：bad key')
    expect((bodies[1]!.messages as { role: string; content: string }[]).at(-1)).toEqual({ role: 'tool', tool_call_id: 'c', content: 'Error: HTTP 401：bad key' })

    const other = scripted([`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'z', function: { name: 'nope', arguments: '{}' } }] } }] })}\n\n`, text('ok')])
    await chatWithTools(other.host, openai, { messages: [] }, [handler], () => {})
    expect((other.bodies[1]!.messages as { content: string }[]).at(-1)!.content).toBe('Error: Unknown tool: nope')
  })

  it('沒有工具時就是一般的串流（不送 tools）', async () => {
    const { host, bodies } = scripted([text('hi')])
    let out = ''
    await chatWithTools(host, openai, { messages: [] }, [], (t) => (out += t))
    expect(out).toBe('hi')
    expect(bodies[0]).not.toHaveProperty('tools')
  })
})

describe('對話裡的網路搜尋', () => {
  beforeEach(() => setChatStore(memoryChatStore()))

  it('回合記下搜尋了什麼和來源；系統提示說明可以搜尋；沒開就不送工具', async () => {
    const searchBody = JSON.stringify({ results: [{ title: 'CWA', url: 'https://cwa.gov.tw/x', content: '晴' }] })
    const bodies: Record<string, unknown>[] = []
    const replies = [callSearch('c1', '台北 天氣'), text('晴天（[CWA](https://cwa.gov.tw/x)）')]
    const host = {
      platform: 'desktop',
      aiStream: async (req: AiRequest, onChunk: (t: string) => void) => (bodies.push(JSON.parse(req.body!)), onChunk(replies[bodies.length - 1]!), { status: 200, body: '' }),
      aiRequest: async (req: AiRequest) => {
        expect(req.slot).toBe('search-tavily')
        return { status: 200, body: searchBody }
      },
    } as unknown as Host
    const slot = globalSlot('w1')
    await sendChat(slot, '台北天氣？', { host, target: openai, search: { engine: 'tavily', baseUrl: 'https://api.tavily.com', maxResults: 5 } })
    const conv = Object.values(useAiChat.getState().convs)[0]!
    const reply = conv.turns.at(-1)!
    expect(reply).toMatchObject({ status: 'done', content: '晴天（[CWA](https://cwa.gov.tw/x)）' })
    expect(reply.searches).toEqual([{ id: 'c1', query: '台北 天氣', status: 'done', results: [{ title: 'CWA', url: 'https://cwa.gov.tw/x' }] }])
    expect((bodies[0]!.messages as { role: string; content: string }[])[0]!.content).toContain('web_search')
    expect((bodies[1]!.messages as { role: string; content: string }[]).at(-1)!.content).toContain('URL: https://cwa.gov.tw/x')

    // 沒開網路搜尋：不送工具，系統提示也不提
    bodies.length = 0
    replies.splice(0, replies.length, text('ok'))
    await sendChat(globalSlot('w2'), 'hi', { host, target: openai })
    expect(bodies[0]).not.toHaveProperty('tools')
    expect((bodies[0]!.messages as { content: string }[])[0]!.content).not.toContain('web_search')
  })

  it('搜尋失敗記在回合上，回答照樣繼續', async () => {
    const replies = [callSearch('c1', 'x'), text('查不到，先用我知道的回答。')]
    let n = 0
    const host = {
      platform: 'desktop',
      aiStream: async (_req: AiRequest, onChunk: (t: string) => void) => (onChunk(replies[n++]!), { status: 200, body: '' }),
      aiRequest: async () => ({ status: 0, body: '這個位址還沒儲存連線：請先在設定按「儲存連線」' }),
    } as unknown as Host
    await sendChat(globalSlot('w1'), 'q', { host, target: openai, search: { engine: 'exa', baseUrl: 'https://api.exa.ai', maxResults: 5 } })
    const reply = Object.values(useAiChat.getState().convs)[0]!.turns.at(-1)!
    expect(reply.status).toBe('done')
    expect(reply.searches).toEqual([{ id: 'c1', query: 'x', status: 'error', error: '這個位址還沒儲存連線：請先在設定按「儲存連線」' }])
  })

  it('系統提示：開了搜尋才說明，附上今天的日期', () => {
    expect(systemPrompt(null)).not.toContain('web_search')
    const s = systemPrompt(null, { search: { today: '2026-12-04' } })
    expect(s).toContain('web_search')
    expect(s).toContain('Today is 2026-12-04')
  })
})

describe('搜尋的設定', () => {
  it('預設關閉；壞掉的值補上預設；筆數夾在 1–20；每個引擎各自的位址', () => {
    expect(defaultAiConfig().search).toMatchObject({ enabled: false, engine: 'tavily', maxResults: 5 })
    const c = normalizeAiConfig({ search: { enabled: true, engine: 'searxng', baseUrls: { searxng: 'https://sx.local', exa: 3 }, maxResults: 99 } })
    expect(c.search).toMatchObject({ enabled: true, engine: 'searxng', maxResults: 20 })
    expect(c.search.baseUrls).toMatchObject({ searxng: 'https://sx.local', exa: 'https://api.exa.ai', deepseek: 'https://api.deepseek.com' })
    expect(searchTarget(c)).toEqual({ engine: 'searxng', baseUrl: 'https://sx.local', maxResults: 20 })
    expect(normalizeAiConfig({ search: { engine: 'google' } }).search.engine).toBe('tavily')
    // 舊的設定（沒有 search）照樣讀得進來
    expect(normalizeAiConfig({ decision: { model: 'jev-1.14.0' } }).search.enabled).toBe(false)
  })
})
