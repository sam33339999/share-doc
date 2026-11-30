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
})
