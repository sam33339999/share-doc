// AI 連線：key 存在 SecretStore（不會回到 renderer），只送到儲存連線時授權的來源；IPC 檢查參數。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { DesktopBackend, MemorySecrets } from '../src/backend'
import { createAiStreams, dispatch } from '../src/bridge'

const dir = mkdtempSync(join(tmpdir(), 'sd-ai-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('AI 連線（桌面版）', () => {
  it('儲存連線、只回報來源和有沒有 key；送出時放進標頭；換來源不帶舊 key；刪掉', async () => {
    const secrets = new MemorySecrets()
    const fetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))
    const backend = new DesktopBackend(dir, { secrets, fetch: fetch as unknown as typeof globalThis.fetch })
    expect(await dispatch(backend, 'aiConnection', ['decision'])).toBeNull()
    expect(await dispatch(backend, 'aiSaveConnection', ['decision', 'https://api.typesafe.ai', ' sk-test '])).toEqual({ origin: 'https://api.typesafe.ai', hasKey: true })
    expect(await dispatch(backend, 'aiConnection', ['generative'])).toBeNull()

    const r = await dispatch(backend, 'aiRequest', [{ slot: 'decision', url: 'https://api.typesafe.ai/v1/systemone', method: 'POST', auth: 'bearer', body: '{}' }])
    expect(r).toEqual({ status: 200, body: '{"ok":true}' })
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ authorization: 'Bearer sk-test' })

    // renderer 指定別的網址：不送
    const bad = (await dispatch(backend, 'aiRequest', [{ slot: 'decision', url: 'https://attacker.test/', method: 'GET', auth: 'bearer' }])) as { status: number }
    expect(bad.status).toBe(0)
    expect(fetch).toHaveBeenCalledTimes(1)

    // 換到別的來源（沒有給新 key）：舊的 key 不會跟過去
    expect(await dispatch(backend, 'aiSaveConnection', ['decision', 'https://proxy.example.com', null])).toEqual({ origin: 'https://proxy.example.com', hasKey: false })
    expect(secrets.get('ai-key:decision')).not.toContain('sk-test')

    await dispatch(backend, 'aiForget', ['decision'])
    expect(await dispatch(backend, 'aiConnection', ['decision'])).toBeNull()
  })

  it('IPC 擋掉不合法的參數', async () => {
    const backend = new DesktopBackend(dir)
    await expect(dispatch(backend, 'aiConnection', ['other'])).rejects.toThrow()
    await expect(dispatch(backend, 'aiSaveConnection', ['decision', 'https://x.test', 42])).rejects.toThrow()
    await expect(dispatch(backend, 'aiSaveConnection', ['decision', 'file:///etc', 'k'])).rejects.toThrow()
    await expect(dispatch(backend, 'aiRequest', [{ slot: 'decision', url: 'file:///etc/passwd', method: 'GET', auth: 'none' }])).rejects.toThrow()
  })
})

describe('AI 串流（桌面版）', () => {
  const req = { slot: 'generative', url: 'http://127.0.0.1:11434/v1/chat/completions', method: 'POST', auth: 'bearer', body: '{}' }
  const body = (parts: string[], hold?: Promise<void>) =>
    new ReadableStream<Uint8Array>({
      async start(c) {
        for (const [i, p] of parts.entries()) {
          if (i === 1 && hold) await hold
          c.enqueue(new TextEncoder().encode(p))
        }
        c.close()
      },
    })

  it('每一段送回發出請求的視窗，最後送 null；key 由 main 放進標頭', async () => {
    const fetch = vi.fn(async () => new Response(body(['he', 'llo'])))
    const backend = new DesktopBackend(dir, { secrets: new MemorySecrets(), fetch: fetch as unknown as typeof globalThis.fetch })
    backend.aiSaveConnection('generative', 'http://127.0.0.1:11434/v1', 'sk-local')
    const streams = createAiStreams(backend)
    const sent: [string, string | null][] = []
    const r = await streams.start(1, 's1', req, (id, text) => sent.push([id, text]))
    expect(r).toEqual({ status: 200, body: '' })
    expect(sent.at(-1)).toEqual(['s1', null])
    expect(sent.slice(0, -1).map((x) => x[1]).join('')).toBe('hello')
    expect(((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>).authorization).toBe('Bearer sk-local')
    expect(streams.size).toBe(0)
  })

  it('參數不對、沒授權的來源', async () => {
    const backend = new DesktopBackend(dir, { secrets: new MemorySecrets(), fetch: vi.fn() as unknown as typeof globalThis.fetch })
    const streams = createAiStreams(backend)
    await expect(streams.start(1, 5, req, () => {})).rejects.toThrow()
    await expect(streams.start(1, 's', { ...req, url: 'file:///etc/passwd' }, () => {})).rejects.toThrow()
    const sent: (string | null)[] = []
    expect(await streams.start(1, 's', req, (_id, t) => sent.push(t))).toMatchObject({ status: 0 })
    expect(sent).toEqual([null])
  })

  it('只能中止自己視窗的串流；視窗關掉時全部中止', async () => {
    const make = () => {
      let release!: () => void
      const hold = new Promise<void>((r) => (release = r))
      const fetch = vi.fn(async (_u: unknown, init?: RequestInit) => {
        const res = new Response(body(['a', 'b'], hold))
        const reader = res.body!.getReader()
        const aborted = new Promise<never>((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))
        return { status: 200, body: { getReader: () => ({ read: () => Promise.race([reader.read(), aborted]) }) } } as unknown as Response
      })
      const backend = new DesktopBackend(dir, { secrets: new MemorySecrets(), fetch: fetch as unknown as typeof globalThis.fetch })
      backend.aiSaveConnection('generative', 'http://127.0.0.1:11434/v1', null)
      return { streams: createAiStreams(backend), release }
    }
    const a = make()
    let first!: () => void
    const gotFirst = new Promise<void>((r) => (first = r))
    const p = a.streams.start(1, 's1', req, (_id, t) => t === 'a' && first())
    await gotFirst
    a.streams.cancel(2, 's1') // 別的視窗：沒用
    expect(a.streams.size).toBe(1)
    a.streams.cancel(1, 's1')
    expect(await p).toMatchObject({ status: 0 })

    const b = make()
    const q = b.streams.start(7, 's1', req, () => {})
    await new Promise((r) => setTimeout(r, 10))
    b.streams.cancelOwner(7)
    expect(await q).toMatchObject({ status: 0 })
    expect(b.streams.size).toBe(0)
  })
})
