// AI 連線：key 存在 SecretStore（不會回到 renderer），請求從 main process 送出時才放進標頭；IPC 檢查參數。
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { DesktopBackend, MemorySecrets } from '../src/backend'
import { dispatch } from '../src/bridge'

const dir = mkdtempSync(join(tmpdir(), 'sd-ai-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('AI 連線（桌面版）', () => {
  it('存 key、只回報有沒有；送出時放進標頭；刪掉', async () => {
    const secrets = new MemorySecrets()
    const fetch = vi.fn(async () => new Response('{"ok":true}', { status: 200 }))
    const backend = new DesktopBackend(dir, { secrets, fetch: fetch as unknown as typeof globalThis.fetch })
    expect(await dispatch(backend, 'aiHasKey', ['decision'])).toBe(false)
    await dispatch(backend, 'aiSetKey', ['decision', ' sk-test '])
    expect(await dispatch(backend, 'aiHasKey', ['decision'])).toBe(true)
    expect(secrets.get('ai-key:decision')).toBe('sk-test')
    expect(await dispatch(backend, 'aiHasKey', ['generative'])).toBe(false)

    const r = await dispatch(backend, 'aiRequest', [{ slot: 'decision', url: 'https://api.typesafe.ai/v1/systemone', method: 'POST', auth: 'bearer', body: '{}' }])
    expect(r).toEqual({ status: 200, body: '{"ok":true}' })
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ authorization: 'Bearer sk-test' })

    await dispatch(backend, 'aiSetKey', ['decision', null])
    expect(await dispatch(backend, 'aiHasKey', ['decision'])).toBe(false)
  })

  it('IPC 擋掉不合法的參數', async () => {
    const backend = new DesktopBackend(dir)
    await expect(dispatch(backend, 'aiHasKey', ['other'])).rejects.toThrow()
    await expect(dispatch(backend, 'aiSetKey', ['decision', 42])).rejects.toThrow()
    await expect(dispatch(backend, 'aiRequest', [{ slot: 'decision', url: 'file:///etc/passwd', method: 'GET', auth: 'none' }])).rejects.toThrow()
  })
})
