import { describe, expect, it } from 'vitest'
import {
  chatRequest, errorMessage, jevChoiceRequest, joinUrl, listModelsRequest, parseChat, parseJevChoice, parseModels,
} from '../src/ai/protocols'
import { defaultAiConfig, normalizeAiConfig, switchProtocol } from '../src/ai/settings'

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
    const t = { baseUrl: 'https://x', model: 'm' }
    expect(() => jevChoiceRequest(t, { state: '', instructions: '', choices: { a: '' } })).toThrow()
    const many = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`k${i}`, '']))
    expect(() => jevChoiceRequest(t, { state: '', instructions: '', choices: many })).toThrow()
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

describe('AI 設定', () => {
  it('壞掉、缺欄位的設定補上預設值', () => {
    expect(normalizeAiConfig(null)).toEqual(defaultAiConfig())
    const c = normalizeAiConfig({ generative: { connections: [{ id: 'x', protocol: 'anthropic' }, { id: 'y', protocol: 'bad' }], defaultId: 'zzz' }, decision: { model: '' } })
    expect(c.generative.connections).toEqual([{ id: 'x', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: '' }])
    expect(c.generative.defaultId).toBe('x')
    expect(c.decision.model).toBe('jev-1.14.0')
  })

  it('換協定：預設值跟著換，自己改過的保留', () => {
    const base = defaultAiConfig().generative.connections[0]!
    expect(switchProtocol(base, 'anthropic')).toMatchObject({ protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' })
    const custom = { ...base, baseUrl: 'http://localhost:4000/v1', model: 'my-model' }
    expect(switchProtocol(custom, 'anthropic')).toMatchObject({ protocol: 'anthropic', baseUrl: 'http://localhost:4000/v1', model: 'my-model' })
  })
})
