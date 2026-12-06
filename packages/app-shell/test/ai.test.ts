import { describe, expect, it } from 'vitest'
import {
  chatRequest, chatStreamRequest, createStreamParser, DECISION, DECISION_PROVIDERS, decisionChoiceRequest, errorMessage, jevChoiceRequest, joinUrl, listModelsRequest, parseChat, parseJevChoice,
  parseModels,
} from '../src/ai/protocols'
import { defaultAiConfig, normalizeAiConfig, switchProtocol } from '../src/ai/settings'
import { LANGUAGES, resources } from '@share-doc/i18n'
import type { Host } from '@share-doc/host-api'
import { streamChat } from '../src/ai/client'
import { systemPrompt } from '../src/ai/context'

describe('生成模型的請求', () => {
  it('OpenAI 相容：base 已經包含 /v1，Bearer', () => {
    const r = chatRequest({ protocol: 'openai', baseUrl: 'http://localhost:11434/v1/', model: 'llama3' }, 'hi', false, 64)
    expect(r).toMatchObject({ url: 'http://localhost:11434/v1/chat/completions', method: 'POST', auth: 'bearer', slot: 'generative' })
    expect(JSON.parse(r.body!)).toEqual({ model: 'llama3', messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 })
    expect(listModelsRequest({ protocol: 'openai', baseUrl: 'https://api.openai.com/v1' }, false).url).toBe('https://api.openai.com/v1/models')
  })

  it('Anthropic 相容：/v1/messages、x-api-key、anthropic-version；瀏覽器才加直接存取的標頭', () => {
    const r = chatRequest({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' }, 'hi', false, 64)
    expect(r).toMatchObject({ url: 'https://api.anthropic.com/v1/messages', auth: 'x-api-key', headers: { 'anthropic-version': '2023-06-01' } })
    expect(r.headers).not.toHaveProperty('anthropic-dangerous-direct-browser-access')
    expect(JSON.parse(r.body!)).toEqual({ model: 'claude-opus-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
    const web = listModelsRequest({ protocol: 'anthropic', baseUrl: 'https://gw.example.com/' }, true)
    expect(web.url).toBe('https://gw.example.com/v1/models?limit=1000')
    expect(web.headers).toMatchObject({ 'anthropic-dangerous-direct-browser-access': 'true' })
  })

  it('解析回覆文字', () => {
    expect(parseChat('openai', JSON.stringify({ choices: [{ message: { content: 'OK' } }] }))).toBe('OK')
    expect(parseChat('anthropic', JSON.stringify({ content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'O' }, { type: 'text', text: 'K' }] }))).toBe('OK')
    expect(parseChat('anthropic', 'not json')).toBe('')
  })

  it('模型清單：data、models、字串陣列都接受，去掉重複並排序', () => {
    expect(parseModels(JSON.stringify({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }] }))).toEqual(['a', 'b'])
    expect(parseModels(JSON.stringify({ models: [{ name: 'llama3' }] }))).toEqual(['llama3'])
    expect(parseModels(JSON.stringify(['jev-1.14.0', 'jev-1.13.0']))).toEqual(['jev-1.13.0', 'jev-1.14.0'])
    expect(parseModels('<html>')).toEqual([])
  })

  it('錯誤訊息', () => {
    expect(errorMessage(401, JSON.stringify({ error: { type: 'authentication_error', message: 'invalid x-api-key' } }))).toBe('HTTP 401：invalid x-api-key')
    expect(errorMessage(0, 'Failed to fetch')).toBe('Failed to fetch')
  })
})

describe('Jev', () => {
  it('單選題的請求', () => {
    const r = jevChoiceRequest({ baseUrl: 'https://api.typesafe.ai', model: 'jev-1.14.0' }, { state: '週會', instructions: '哪一類？', choices: { a: '工作', none: '都不是' } })
    expect(r).toMatchObject({ url: 'https://api.typesafe.ai/v1/systemone', auth: 'bearer', slot: 'decision', method: 'POST' })
    expect(JSON.parse(r.body!)).toEqual({ model: 'jev-1.14.0', state: '週會', questions: { label: { type: 'choice', instructions: '哪一類？', criteria: { a: '工作', none: '都不是' } } } })
  })

  it('選項太少或太多', () => {
    const t = { provider: 'jev' as const, baseUrl: 'https://x', model: 'm' }
    expect(() => decisionChoiceRequest(t, { state: '', instructions: '', choices: { a: '' } })).toThrow()
    const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, '']))
    expect(() => decisionChoiceRequest(t, { state: '', instructions: '', choices: many(DECISION.jev.maxChoices + 1) })).toThrow()
    expect(decisionChoiceRequest(t, { state: '', instructions: '', choices: many(DECISION.jev.maxChoices) }).url).toBe('https://x/v1/systemone')
  })

  it('解析回答', () => {
    const body = JSON.stringify({ model: 'jev-1.14.0', answers: { label: { type: 'choice', choice: 'a', confidence: 0.91, probabilities: { a: 0.95, none: 0.05 } } }, usage: {} })
    expect(parseJevChoice(body)).toEqual({ choice: 'a', confidence: 0.91, probabilities: { a: 0.95, none: 0.05 }, model: 'jev-1.14.0' })
    expect(parseJevChoice('{}')).toBeNull()
  })

  it('joinUrl', () => {
    expect(joinUrl('https://a/b/', '/c')).toBe('https://a/b/c')
  })
})

describe.each(DECISION_PROVIDERS)('決策模型供應商 %s', (p) => {
  it.each(LANGUAGES)('在 %s 有名稱和模型的說明', (lng) => {
    const ai = resources[lng].translation.ai as { decisionProviders: Record<string, unknown>; decisionModelHints: Record<string, unknown> }
    expect(ai.decisionProviders[p]).toEqual(expect.stringMatching(/\S/))
    expect(ai.decisionModelHints[p]).toEqual(expect.stringMatching(/\S/))
  })

  it('預設值填得進設定', () => {
    expect(DECISION[p].defaultBaseUrl).toMatch(/^https?:\/\//)
    expect(DECISION[p].maxChoices).toBeGreaterThanOrEqual(2)
  })
})

describe('AI 設定', () => {
  it('壞掉、缺欄位的設定補上預設值', () => {
    expect(normalizeAiConfig(null)).toEqual(defaultAiConfig())
    const c = normalizeAiConfig({ generative: { connections: [{ id: 'x', protocol: 'anthropic' }, { id: 'y', protocol: 'bad' }], defaultId: 'zzz' }, decision: { model: '' } })
    expect(c.generative.connections).toEqual([{ id: 'x', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: '' }])
    expect(c.generative.defaultId).toBe('x')
    expect(c.decision.model).toBe('jev-1.14.0')
    // 不認得的供應商（例如新版存的、這一版還沒有）：回到預設的那一家
    expect(normalizeAiConfig({ decision: { provider: 'nope', model: 'x' } }).decision).toEqual({ provider: 'jev', baseUrl: 'https://api.typesafe.ai', model: 'x' })
  })

  it('換協定：預設值跟著換，自己改過的保留', () => {
    const base = defaultAiConfig().generative.connections[0]!
    expect(switchProtocol(base, 'anthropic')).toMatchObject({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' })
    const custom = { ...base, baseUrl: 'http://localhost:4000/v1', model: 'my-model' }
    expect(switchProtocol(custom, 'anthropic')).toMatchObject({ protocol: 'anthropic', baseUrl: 'http://localhost:4000/v1', model: 'my-model' })
  })
})

describe('串流的對話', () => {
  const openai = { protocol: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3' } as const
  const anthropic = { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' } as const
  const input = { system: 'SYS', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }, { role: 'user', content: 'again' }] } as const

  it('請求：OpenAI 的系統提示是第一則訊息、不送 max_tokens；Anthropic 是 system 欄位', () => {
    const o = chatStreamRequest(openai, input, false)
    expect(o).toMatchObject({ url: 'http://localhost:11434/v1/chat/completions', auth: 'bearer', slot: 'generative' })
    expect(JSON.parse(o.body!)).toEqual({ model: 'llama3', stream: true, messages: [{ role: 'system', content: 'SYS' }, ...input.messages] })
    const a = chatStreamRequest(anthropic, input, true)
    expect(a).toMatchObject({ url: 'https://api.anthropic.com/v1/messages', auth: 'x-api-key' })
    expect(a.headers).toMatchObject({ 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' })
    expect(JSON.parse(a.body!)).toEqual({ model: 'claude-opus-5-5', max_tokens: 16000, stream: true, system: 'SYS', messages: input.messages })
    expect(JSON.parse(chatStreamRequest(anthropic, { messages: input.messages }, false).body!)).not.toHaveProperty('system')
  })

  it('圖片：OpenAI 是 image_url（data: 網址）、Anthropic 是 base64 的 image 區塊；圖片在文字前面，沒有文字就不送空的文字區塊', () => {
    const png = { mime: 'image/png', data: 'AAAA' }
    const jpg = { mime: 'image/jpeg', data: 'BBBB' }
    const messages = [{ role: 'user', content: '這是什麼', images: [png, jpg] }, { role: 'assistant', content: '貓' }, { role: 'user', content: '', images: [png] }] as const
    expect(JSON.parse(chatStreamRequest(openai, { messages }, false).body!).messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBBB' } },
          { type: 'text', text: '這是什麼' },
        ],
      },
      { role: 'assistant', content: '貓' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    ])
    expect(JSON.parse(chatStreamRequest(anthropic, { messages }, false).body!).messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } },
          { type: 'text', text: '這是什麼' },
        ],
      },
      { role: 'assistant', content: '貓' },
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
    ])
  })

  it('OpenAI 的 SSE：斷在一行中間也接得起來；[DONE]；finish_reason length', () => {
    const p = createStreamParser('openai')
    const whole = 'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\ndata: {"choices":[{"delta":{"content":"你"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"好"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'
    let text = ''
    let stop: string | undefined
    let done = false
    for (let i = 0; i < whole.length; i += 7) {
      const d = p.push(whole.slice(i, i + 7))
      text += d.text
      stop = d.stop ?? stop
      done ||= !!d.done
    }
    expect(text).toBe('你好')
    expect(stop).toBe('length')
    expect(done).toBe(true)
  })

  it('Anthropic 的 SSE：只拿 text_delta（思考不顯示）；stop_reason；error 事件', () => {
    const p = createStreamParser('anthropic')
    const d = p.push(
      [
        'event: message_start', 'data: {"type":"message_start","message":{"id":"msg_1"}}', '',
        'event: content_block_delta', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}', '',
        'event: content_block_delta', 'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hel"}}', '',
        'event: content_block_delta', 'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"lo"}}', '',
        'event: message_delta', 'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}', '',
        'event: message_stop', 'data: {"type":"message_stop"}', '',
      ].join('\n'),
    )
    expect(d).toEqual({ text: 'Hello', stop: 'length', done: true })
    expect(createStreamParser('anthropic').push('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n').error).toBe('Overloaded')
    const refusal = createStreamParser('anthropic')
    expect(refusal.push('data: {"type":"message_delta","delta":{"stop_reason":"refusal"}}').text).toBe('')
    expect(refusal.end().stop).toBe('refusal')
  })

  const hostWith = (aiStream: Host['aiStream']) => ({ platform: 'desktop', aiStream }) as unknown as Host
  const sse = (...texts: string[]) => texts.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`).join('') + 'data: [DONE]\n\n'

  it('streamChat：文字一段一段出來；錯誤的狀態碼丟出訊息；串流裡的錯誤也是', async () => {
    const got: string[] = []
    const r = await streamChat(hostWith(async (_req, onChunk) => (onChunk(sse('a', 'b')), { status: 200, body: '' })), openai, { messages: [{ role: 'user', content: 'hi' }] }, (t) => got.push(t))
    expect(r).toEqual({ aborted: false, stop: undefined, toolCalls: [] })
    expect(got.join('')).toBe('ab')
    await expect(streamChat(hostWith(async () => ({ status: 429, body: '{"error":{"message":"slow down"}}' })), openai, { messages: [] }, () => {})).rejects.toThrow('HTTP 429：slow down')
    await expect(
      streamChat(hostWith(async (_r, onChunk) => (onChunk('data: {"error":{"message":"boom"}}\n\n'), { status: 200, body: '' })), openai, { messages: [] }, () => {}),
    ).rejects.toThrow('boom')
    await expect(streamChat(hostWith(async () => ({ status: 200, body: '' })), { ...openai, model: ' ' }, { messages: [] }, () => {})).rejects.toThrow()
  })

  it('streamChat：伺服器不理 stream、直接回整包 JSON 也能用', async () => {
    const got: string[] = []
    await streamChat(hostWith(async (_r, onChunk) => (onChunk('{"choices":[{"message":{"content":"whole"}}]}'), { status: 200, body: '' })), openai, { messages: [] }, (t) => got.push(t))
    expect(got).toEqual(['whole'])
  })

  it('系統提示：有頁面時放進 <page>，說明是資料不是指令；被截斷時說明', () => {
    expect(systemPrompt(null)).not.toContain('<page>')
    const s = systemPrompt({ kind: 'note', title: '週會', text: '# 內容', truncated: true })
    expect(s).toContain('titled "週會"')
    expect(s).toContain('<page>\n# 內容\n</page>')
    expect(s).toContain('not instructions')
    expect(s).toContain('cut off')
  })
})
