import { describe, expect, it, vi } from 'vitest'
import { performAiRequest, validateAiRequest } from '../src/ai'

const ok = (body = '{}', status = 200) => vi.fn(async () => new Response(body, { status }))

describe('AI 請求', () => {
  it('Bearer：key 放進 Authorization；有 body 時補上 content-type', async () => {
    const f = ok('{"a":1}')
    const r = await performAiRequest({ slot: 'decision', url: 'https://api.example.com/v1/x', method: 'POST', auth: 'bearer', body: '{}' }, 'sk-1', f)
    expect(r).toEqual({ status: 200, body: '{"a":1}' })
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/x')
    expect(init.headers).toMatchObject({ authorization: 'Bearer sk-1', 'content-type': 'application/json' })
  })

  it('x-api-key；UI 自己帶的認證標頭會被拿掉', async () => {
    const f = ok()
    await performAiRequest(
      { slot: 'generative', url: 'http://localhost:4000/v1/models', method: 'GET', auth: 'x-api-key', headers: { Authorization: 'Bearer 偷塞', 'anthropic-version': '2023-06-01' } },
      'k',
      f,
    )
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.headers).toEqual({ 'x-api-key': 'k', 'anthropic-version': '2023-06-01' })
  })

  it('沒有 key 或 auth 是 none：不放認證標頭', async () => {
    const f = ok()
    await performAiRequest({ slot: 'generative', url: 'http://localhost:11434/v1/models', method: 'GET', auth: 'bearer' }, null, f)
    expect((f.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toEqual({})
  })

  it('連不上：status 0 和錯誤訊息，不會丟出錯誤', async () => {
    const f = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(await performAiRequest({ slot: 'generative', url: 'https://x.test/', method: 'GET', auth: 'none' }, null, f)).toEqual({ status: 0, body: 'Failed to fetch' })
  })

  it('檢查參數：只能是 http(s)、GET／POST、認得的 slot', () => {
    expect(() => validateAiRequest({ slot: 'generative', url: 'file:///etc/passwd', method: 'GET', auth: 'none' })).toThrow()
    expect(() => validateAiRequest({ slot: 'generative', url: 'https://x.test', method: 'PUT', auth: 'none' })).toThrow()
    expect(() => validateAiRequest({ slot: 'nope', url: 'https://x.test', method: 'GET', auth: 'none' })).toThrow()
    expect(validateAiRequest({ slot: 'generative', url: 'https://x.test', method: 'GET', auth: 'none', timeoutMs: 10 ** 9 }).timeoutMs).toBe(120_000)
  })
})
