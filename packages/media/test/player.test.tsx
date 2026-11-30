import type { GifInfo } from '@share-doc/host-api'
import { initI18n } from '@share-doc/i18n'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { GifPlayer, type GifSource } from '../src/GifPlayer'

initI18n()

function fakeSource(): GifSource & { frames: number[] } {
  const info: GifInfo = { width: 4, height: 2, frameCount: 5, delays: [100, 100, 100, 100, 100], starts: [0, 100, 200, 300, 400], duration: 500 }
  const frames: number[] = []
  return {
    frames,
    info: async () => info,
    frame: async (i) => {
      frames.push(i)
      return new Uint8Array(4 * 2 * 4).fill(i * 40)
    },
    thumbnails: async () => ({ meta: { frames: [0, 2, 4], thumbWidth: 2, thumbHeight: 1 }, data: new Uint8Array(2 * 3 * 1 * 4) }),
  }
}

async function mount(source: GifSource, autoPlay = false) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => root.render(<GifPlayer source={source} autoPlay={autoPlay} />))
  await vi.waitFor(() => expect(el.querySelector('[data-testid="gif-canvas"]')).not.toBeNull())
  return { el, root, q: (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`)! }
}

describe('GifPlayer', () => {
  it('逐格前進、後退（會繞回）', async () => {
    const { q, root } = await mount(fakeSource())
    expect(q('gif-frame-label').textContent).toContain('1 / 5')
    await act(async () => q('gif-next').click())
    expect(q('gif-frame-label').textContent).toContain('2 / 5')
    await act(async () => q('gif-prev').click())
    await act(async () => q('gif-prev').click())
    expect(q('gif-frame-label').textContent).toContain('5 / 5')
    await vi.waitFor(() => expect(q('gif-canvas').dataset.frame).toBe('4'))
    root.unmount()
  })

  it('拖曳時間軸跳到對應的格子', async () => {
    const { q, root } = await mount(fakeSource())
    const track = q('gif-scrubber')
    const r = track.getBoundingClientRect()
    await act(async () => {
      track.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + r.width * 0.65, buttons: 1, pointerId: 1 }))
    })
    expect(q('gif-frame-label').textContent).toContain('4 / 5')
    expect(q('gif-time').textContent).toMatch(/^0\.30s/)
    root.unmount()
  })

  it('播放時依每一格的停留時間前進，速度可以調整', async () => {
    const src = fakeSource()
    const { q, root } = await mount(src, true)
    await vi.waitFor(() => expect(q('gif-frame-label').textContent).toContain('3 / 5'), { timeout: 1000 })
    await act(async () => q('gif-play').click()) // 暫停
    const at = q('gif-frame-label').textContent
    await new Promise((r) => setTimeout(r, 250))
    expect(q('gif-frame-label').textContent).toBe(at)
    root.unmount()
  })

  it('拿格子比播放慢時：等畫出來才換下一格，同一格不重複要（不會越堆越多）', async () => {
    // 每格停留 20ms，但 Host 要 120ms 才給得出來（大張 GIF、main process 忙的時候）
    const info: GifInfo = { width: 4, height: 2, frameCount: 50, delays: Array(50).fill(20), starts: Array.from({ length: 50 }, (_, i) => i * 20), duration: 1000 }
    let inFlight = 0
    let maxInFlight = 0
    const requested: number[] = []
    const src: GifSource = {
      info: async () => info,
      frame: async (i) => {
        requested.push(i)
        maxInFlight = Math.max(maxInFlight, ++inFlight)
        await new Promise((r) => setTimeout(r, 120))
        inFlight--
        return new Uint8Array(4 * 2 * 4)
      },
      thumbnails: async () => ({ meta: { frames: [0], thumbWidth: 2, thumbHeight: 1 }, data: new Uint8Array(2 * 1 * 4) }),
    }
    const { q, root } = await mount(src, true)
    await new Promise((r) => setTimeout(r, 1000))
    const shown = Number(q('gif-canvas').dataset.frame)
    root.unmount()
    // 目前這格 + 預先載入的下一格，最多同時兩個
    expect(maxInFlight).toBeLessThanOrEqual(2)
    expect(new Set(requested).size, `重複要了同一格：${requested}`).toBe(requested.length)
    // 播放變慢（約 120ms 一格），但要的格子不會超前畫出來的太多
    expect(shown).toBeGreaterThan(2)
    expect(Math.max(...requested)).toBeLessThanOrEqual(shown + 2)
  })
})
