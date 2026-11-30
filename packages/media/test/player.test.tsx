import type { GifInfo } from '@share-doc/host-api'
import { initI18n } from '@share-doc/i18n'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { GifPlayer, type GifSource } from '../src/GifPlayer'
import { GIF_SEEK_EVENT } from '../src/timeline'

initI18n()

function fakeSource(): GifSource & { frames: number[] } {
  const info: GifInfo = { width: 4, height: 2, frameCount: 5, delays: [100, 100, 100, 100, 100], starts: [0, 100, 200, 300, 400], duration: 500, segments: [0] }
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

async function mount(source: GifSource, autoPlay = false, onCopyLink?: (p: { timeMs: number; frame: number }) => void) {
  const el = document.createElement('div')
  document.body.appendChild(el)
  const root = createRoot(el)
  await act(async () => root.render(<GifPlayer source={source} autoPlay={autoPlay} onCopyLink={onCopyLink} alt="demo.gif" />))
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
    const info: GifInfo = { width: 4, height: 2, frameCount: 50, delays: Array(50).fill(20), starts: Array.from({ length: 50 }, (_, i) => i * 20), duration: 1000, segments: [0] }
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

  it('自動切出來的段落：時間軸上的標記、上一段 / 下一段、目前第幾段；只有一段時不顯示', async () => {
    const one = await mount(fakeSource())
    expect(one.q('gif-seg-label')).toBeNull()
    expect(one.q('gif-next-seg')).toBeNull()
    one.root.unmount()

    const src = fakeSource()
    const base = await src.info()
    src.info = async () => ({ ...base, segments: [0, 3] })
    const { q, el, root } = await mount(src)
    expect(el.querySelectorAll('[data-testid="gif-seg-mark"]')).toHaveLength(1)
    expect(q('gif-seg-label').textContent).toContain('1 / 2')
    await act(async () => q('gif-next-seg').click())
    expect(q('gif-frame-label').textContent).toContain('4 / 5')
    expect(q('gif-seg-label').textContent).toContain('2 / 2')
    // 在段落中間按「上一段」回到這段開頭，在開頭再按才到上一段
    await act(async () => q('gif-next').click())
    await act(async () => q('gif-prev-seg').click())
    expect(q('gif-frame-label').textContent).toContain('4 / 5')
    await act(async () => q('gif-prev-seg').click())
    expect(q('gif-frame-label').textContent).toContain('1 / 5')
    root.unmount()
  })

  it('外面要求跳轉（連結）：時間、格數、段落，跳過去後暫停；還沒載入完時先記著', async () => {
    const src = fakeSource()
    const base = await src.info()
    let release!: () => void
    const ready = new Promise<void>((r) => (release = r))
    src.info = async () => {
      await ready
      return { ...base, segments: [0, 3] }
    }
    const el = document.createElement('div')
    document.body.appendChild(el)
    const root = createRoot(el)
    await act(async () => root.render(<GifPlayer source={src} autoPlay />))
    const player = el.querySelector<HTMLElement>('[data-gif-player]')!
    player.dispatchEvent(new CustomEvent(GIF_SEEK_EVENT, { detail: { t: 0.25 } }))
    await act(async () => release())
    const label = () => el.querySelector('[data-testid="gif-frame-label"]')?.textContent ?? ''
    await vi.waitFor(() => expect(label()).toContain('3 / 5'))
    expect(el.querySelector('[data-testid="gif-play"]')!.getAttribute('aria-label')).toBe('播放')

    await act(async () => void player.dispatchEvent(new CustomEvent(GIF_SEEK_EVENT, { detail: { frame: 5 } })))
    expect(label()).toContain('5 / 5')
    await act(async () => void player.dispatchEvent(new CustomEvent(GIF_SEEK_EVENT, { detail: { seg: 2 } })))
    expect(label()).toContain('4 / 5')
    expect(player.dataset.gifName).toBe('')
    root.unmount()
  })

  it('複製連結：回傳目前的時間和格數', async () => {
    const copied: { timeMs: number; frame: number }[] = []
    const { q, el, root } = await mount(fakeSource(), false, (p) => copied.push(p))
    expect(el.querySelector<HTMLElement>('[data-gif-player]')!.dataset.gifName).toBe('demo.gif')
    await act(async () => q('gif-next').click())
    await act(async () => q('gif-next').click())
    await act(async () => q('gif-copy-link').click())
    expect(copied).toEqual([{ timeMs: 200, frame: 3 }])
    root.unmount()
  })
})
