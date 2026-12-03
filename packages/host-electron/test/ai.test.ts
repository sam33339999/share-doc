// AI 連線：key 存在 SecretStore（不會回到 renderer），只送到儲存連線時授權的來源；IPC 檢查參數。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { DesktopBackend, MemorySecrets } from '../src/backend'
import { dispatch } from '../src/bridge'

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
