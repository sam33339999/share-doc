import { describe, expect, it, vi } from 'vitest'
import { AI_ABORTED, AI_SLOTS, aiKeyName, isAiSlot, NOT_AUTHORIZED, nextAiConnection, performAiRequest, performAiStream, searchSlot, validateAiRequest } from '../src/ai'

const ok = (body = '{}', status = 200) => vi.fn(async () => new Response(body, { status }))

describe('連線的種類', () => {
  it('每個搜尋引擎各自一組 key', () => {
    expect(AI_SLOTS).toEqual(['generative', 'decision', 'search-exa', 'search-tavily', 'search-searxng', 'search-deepseek'])
    expect(isAiSlot(searchSlot('searxng'))).toBe(true)
    expect(isAiSlot('search-google')).toBe(false)
    expect(isAiSlot('search')).toBe(false)
    expect(aiKeyName('search-exa')).toBe('ai-key:search-exa')
    expect(() => validateAiRequest({ slot: 'search-tavily', url: 'https://api.tavily.com/search', method: 'POST', auth: 'bearer' })).not.toThrow()
  })
})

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

/** 一段一段給的回應；`gate` 還沒放行時停在那一段之前。 */
function streamed(parts: string[], gate?: Promise<void>, status = 200): Response {
  const enc = new TextEncoder()
  let i = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(c) {
        if (i === 1 && gate) await gate
        if (i < parts.length) c.enqueue(enc.encode(parts[i++]!))
        else c.close()
      },
    }),
    { status },
  )
}

describe('AI 串流', () => {
  const req = { slot: 'generative', url: 'https://api.example.com/v1/chat/completions', method: 'POST', auth: 'bearer', body: '{}' } as const
  const conn = { origin: 'https://api.example.com', key: 'sk-1' }

  it('一段一段交給 onChunk，key 放進標頭；結束時 body 是空的', async () => {
    const f = vi.fn(async () => streamed(['data: a\n\n', 'data: b\n\n']))
    const got: string[] = []
    const r = await performAiStream(req, conn, (t) => got.push(t), undefined, f)
    expect(r).toEqual({ status: 200, body: '' })
    expect(got.join('')).toBe('data: a\n\ndata: b\n\n')
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1]
    expect(init.headers).toMatchObject({ authorization: 'Bearer sk-1' })
    expect(init.redirect).toBe('error')
  })

  it('一個字被切在兩段中間也不會壞', async () => {
    const bytes = new TextEncoder().encode('中文')
    const res = new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes.slice(0, 2))
          c.enqueue(bytes.slice(2))
          c.close()
        },
      }),
    )
    const got: string[] = []
    await performAiStream(req, conn, (t) => got.push(t), undefined, async () => res)
    expect(got.join('')).toBe('中文')
  })

  it('錯誤的狀態碼：不呼叫 onChunk，body 是錯誤內容', async () => {
    const onChunk = vi.fn()
    const r = await performAiStream(req, conn, onChunk, undefined, async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }))
    expect(r).toEqual({ status: 401, body: '{"error":{"message":"bad key"}}' })
    expect(onChunk).not.toHaveBeenCalled()
  })

  it('沒授權的來源不送出', async () => {
    const f = vi.fn()
    expect(await performAiStream({ ...req, url: 'https://attacker.test/v1' }, conn, () => {}, undefined, f as unknown as typeof fetch)).toEqual({ status: 0, body: NOT_AUTHORIZED })
    expect(await performAiStream(req, null, () => {}, undefined, f as unknown as typeof fetch)).toEqual({ status: 0, body: NOT_AUTHORIZED })
    expect(f).not.toHaveBeenCalled()
  })

  it('中止：已經收到的保留，回傳 status 0', async () => {
    const ctrl = new AbortController()
    const never = new Promise<void>(() => {})
    const f = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const res = streamed(['first', 'second'], never)
      init?.signal?.addEventListener('abort', () => void res.body?.cancel().catch(() => {}))
      // 真的 fetch 在中止時 read() 會丟出錯誤；這裡用 Promise.race 模擬
      const reader = res.body!.getReader()
      const aborted = new Promise<never>((_, rej) => init?.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))))
      return { status: 200, body: { getReader: () => ({ read: () => Promise.race([reader.read(), aborted]) }) } } as unknown as Response
    })
    const got: string[] = []
    const p = performAiStream(req, conn, (t) => {
      got.push(t)
      ctrl.abort()
    }, ctrl.signal, f as unknown as typeof fetch)
    expect(await p).toEqual({ status: 0, body: AI_ABORTED })
    expect(got).toEqual(['first'])
  })
})
