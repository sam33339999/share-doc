// 時間軸的純函式（方便單獨測試）。

/** 時間（毫秒）對應到第幾格：最後一個 start ≤ t 的格子。 */
export function frameAt(starts: readonly number[], t: number): number {
  let lo = 0
  let hi = starts.length - 1
  if (hi < 0) return 0
  if (t <= 0) return 0
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid]! <= t) lo = mid
    else hi = mid - 1
  }
  return lo
}

export function formatTime(ms: number): string {
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(2)}s`
  const m = Math.floor(s / 60)
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')}`
}

/** 最近使用的畫格快取（避免播放和來回拖曳時一直重新要求同一格）。 */
export class FrameCache<T> {
  private map = new Map<number, T>()
  constructor(private capacity: number) {}
  get(i: number): T | undefined {
    const v = this.map.get(i)
    if (v !== undefined) {
      this.map.delete(i)
      this.map.set(i, v)
    }
    return v
  }
  set(i: number, v: T) {
    this.map.delete(i)
    this.map.set(i, v)
    if (this.map.size > this.capacity) this.map.delete(this.map.keys().next().value!)
  }
  get size() {
    return this.map.size
  }
}

export const SPEEDS = [0.25, 0.5, 1, 1.5, 2] as const

/** 第 index 格在第幾段（從 0 開始）；segments 是每段第一格的 index。 */
export function segmentAt(segments: readonly number[], index: number): number {
  let s = 0
  for (let k = 0; k < segments.length; k++) if (segments[k]! <= index) s = k
  return s
}

/** 播放器外面要求跳轉（`[[筆記#t=2.5]]` 等連結）：在播放器的根元素上 dispatch 這個事件。 */
export const GIF_SEEK_EVENT = 'sd-gif-seek'

export interface GifSeek {
  /** 秒。 */
  t?: number
  /** 第幾格，從 1 開始。 */
  frame?: number
  /** 第幾段，從 1 開始。 */
  seg?: number
}

/** 跳轉目標 → 格 index（超出範圍時夾在最後一格）。 */
export function seekIndex(info: { frameCount: number; starts: readonly number[]; duration: number; segments?: readonly number[] }, s: GifSeek): number | null {
  const last = info.frameCount - 1
  if (s.frame !== undefined) return Math.min(Math.max(0, s.frame - 1), last)
  if (s.seg !== undefined) {
    const segs = info.segments?.length ? info.segments : [0]
    return segs[Math.min(Math.max(0, s.seg - 1), segs.length - 1)]!
  }
  if (s.t !== undefined) return frameAt(info.starts, Math.min(s.t * 1000, Math.max(0, info.duration - 1)))
  return null
}
