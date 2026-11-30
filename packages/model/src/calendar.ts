// 日曆檢視用的日期計算（純函式，不碰時區：日期欄位存的是 YYYY-MM-DD 字串）。

/** 日期欄位的值 → YYYY-MM-DD；不是日期就是 null。 */
export function dayKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!m) return null
  const [, y, mo, d] = m
  const date = new Date(Date.UTC(+y!, +mo! - 1, +d!))
  // 擋掉 2026-02-31 這種不存在的日期
  return date.getUTCMonth() === +mo! - 1 && date.getUTCDate() === +d! ? `${y}-${mo}-${d}` : null
}

const pad = (n: number) => String(n).padStart(2, '0')
const key = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`

/** 「年-月」，例如 2026-11。 */
export function monthKey(year: number, month: number): string {
  return `${year}-${pad(month)}`
}

/** 往前或往後 n 個月（month 是 1–12）。 */
export function shiftMonth(year: number, month: number, n: number): { year: number; month: number } {
  const i = year * 12 + (month - 1) + n
  return { year: Math.floor(i / 12), month: (i % 12) + 1 }
}

/**
 * 月曆的格子：從包含 1 號那一週的第一天開始，固定 6 週 × 7 天（版面不會跳）。
 * weekStart：0 = 星期日開始，1 = 星期一開始。
 */
export function monthGrid(year: number, month: number, weekStart: 0 | 1 = 0): string[] {
  const first = new Date(Date.UTC(year, month - 1, 1))
  const offset = (first.getUTCDay() - weekStart + 7) % 7
  const start = Date.UTC(year, month - 1, 1 - offset)
  return Array.from({ length: 42 }, (_, i) => key(new Date(start + i * 86_400_000)))
}

/** 今天（本地時區）的 YYYY-MM-DD。 */
export function todayKey(now = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
