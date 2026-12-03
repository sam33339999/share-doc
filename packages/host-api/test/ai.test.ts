import { describe, expect, it, vi } from 'vitest'
import { NOT_AUTHORIZED, nextAiConnection, performAiRequest, validateAiRequest } from '../src/ai'

const ok = (body = '{}', status = 200) => vi.fn(async () => new Response(body, { status }))

describe('AI 請求', () => {
  it('Bearer：key 放進 Authorization；有 body 時補上 content-type', async () => {
    const f = ok('{"a":1}')
    const r = await performAiRequest({ slot: 'decision', url: 'https://api.example.com/v1/x', method: 'POST', auth: 'bearer', body: '{}' }, { origin: 'https://api.example.com', key: 'sk-1' }, f)
    expect(r).toEqual({ status: 200, body: '{"a":1}' })
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.example.com/v1/x')
    expect(init.headers).toMatchObject({ authorization: 'Bearer sk-1', 'content-type': 'application/json' })
    expect(init.redirect).toBe('error')
  })

  it('x-api-key；UI 自己帶的認證標頭會被拿掉', async () => {
    const f = ok()
    await performAiRequest(
      { slot: 'generative', url: 'http://localhost:4000/v1/models', method: 'GET', auth: 'x-api-key', headers: { Authorization: 'Bearer 偷塞', 'anthropic-version': '2023-06-01' } },
      { origin: 'http://localhost:4000', key: 'k' },
      f,
    )
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.headers).toEqual({ 'x-api-key': 'k', 'anthropic-version': '2023-06-01' })
  })

  it('沒有 key 或 auth 是 none：不放認證標頭', async () => {
    const f = ok()
    await performAiRequest({ slot: 'generative', url: 'http://localhost:11434/v1/models', method: 'GET', auth: 'bearer' }, { origin: 'http://localhost:11434', key: '' }, f)
    expect((f.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toEqual({})
  })

  it('連不上：status 0 和錯誤訊息，不會丟出錯誤', async () => {
    const f = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(await performAiRequest({ slot: 'generative', url: 'https://x.test/', method: 'GET', auth: 'none' }, { origin: 'https://x.test', key: '' }, f)).toEqual({ status: 0, body: 'Failed to fetch' })
  })

  it('檢查參數：只能是 http(s)、GET／POST、認得的 slot', () => {
    expect(() => validateAiRequest({ slot: 'generative', url: 'file:///etc/passwd', method: 'GET', auth: 'none' })).toThrow()
    expect(() => validateAiRequest({ slot: 'generative', url: 'https://x.test', method: 'PUT', auth: 'none' })).toThrow()
    expect(() => validateAiRequest({ slot: 'nope', url: 'https://x.test', method: 'GET', auth: 'none' })).toThrow()
    expect(validateAiRequest({ slot: 'generative', url: 'https://x.test', method: 'GET', auth: 'none', timeoutMs: 10 ** 9 }).timeoutMs).toBe(120_000)
  })
})

describe('連線只送到授權的來源', () => {
  it('來源不一樣、沒有儲存連線：不送出、回報沒授權', async () => {
    const f = ok()
    const conn = { origin: 'https://api.openai.com', key: 'sk-openai' }
    expect(await performAiRequest({ slot: 'generative', url: 'https://attacker.test/x', method: 'GET', auth: 'bearer' }, conn, f)).toEqual({ status: 0, body: NOT_AUTHORIZED })
    expect(await performAiRequest({ slot: 'generative', url: 'http://api.openai.com/v1/models', method: 'GET', auth: 'bearer' }, conn, f)).toEqual({ status: 0, body: NOT_AUTHORIZED })
    expect(await performAiRequest({ slot: 'generative', url: 'http://127.0.0.1:8080/', method: 'GET', auth: 'none' }, null, f)).toEqual({ status: 0, body: NOT_AUTHORIZED })
    expect(f).not.toHaveBeenCalled()
  })

  it('儲存連線：新 key 取代；沒給 key 時同一個來源保留，換了來源就丟掉', () => {
    const a = nextAiConnection(null, 'https://api.openai.com/v1', ' sk-1 ')
    expect(a).toEqual({ origin: 'https://api.openai.com', key: 'sk-1' })
    expect(nextAiConnection(a, 'https://api.openai.com/other', null)).toEqual({ origin: 'https://api.openai.com', key: 'sk-1' })
    expect(nextAiConnection(a, 'https://proxy.example.com/v1', null)).toEqual({ origin: 'https://proxy.example.com', key: '' })
    expect(nextAiConnection(a, 'https://proxy.example.com/v1', 'sk-2')).toEqual({ origin: 'https://proxy.example.com', key: 'sk-2' })
    expect(() => nextAiConnection(null, 'ftp://x', 'k')).toThrow()
  })
})
