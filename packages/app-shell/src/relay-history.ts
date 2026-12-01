// 用過的 Relay 位址（同步來源），存在 localStorage，讓同步設定和「加入 Relay 上的工作區」可以直接選。
// 最近用的在最前面。舊版只記一個（sd:last-relay-url），第一次讀的時候併進來。

const KEY = 'sd:relay-history'
const LEGACY_KEY = 'sd:last-relay-url'
const MAX = 10

export const DEFAULT_RELAY_URL = 'ws://127.0.0.1:8787/sync'

function read(): string[] {
  let list: string[] = []
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown
    if (Array.isArray(v)) list = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '')
  } catch {
    // 壞掉的資料當作沒有
  }
  const legacy = localStorage.getItem(LEGACY_KEY)?.trim()
  if (legacy && !list.includes(legacy)) list.push(legacy)
  return list
}

function write(list: string[]) {
  localStorage.setItem(KEY, JSON.stringify(list))
  localStorage.removeItem(LEGACY_KEY)
}

/** 用過的 Relay，最近的在前面。 */
export function getRelayHistory(): string[] {
  return read()
}

/** 記住這個 Relay（移到最前面）。 */
export function rememberRelay(url: string) {
  const u = url.trim()
  if (!u) return
  write([u, ...read().filter((x) => x !== u)].slice(0, MAX))
}

/** 從清單移除。 */
export function forgetRelay(url: string) {
  write(read().filter((x) => x !== url))
}

/** 打開表單時預先填的位址：最近用過的，沒有就用本機預設。 */
export function lastRelay(): string {
  return read()[0] ?? DEFAULT_RELAY_URL
}
