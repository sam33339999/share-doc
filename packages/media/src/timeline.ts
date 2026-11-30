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
