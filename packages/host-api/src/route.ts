// 網址路由：目前開著哪個工作區、哪一頁、哪一列，寫在網址的 hash 裡（`#/<工作區>/<頁面>/<資料列>`）。
// - Web 版：重新整理、上一頁 / 下一頁、把網址開在新分頁都會回到同一頁。
// - 桌面版：每個視窗的網址各自記著自己開的頁面（開新視窗就是帶著 hash 開），
//   外部的 `share-doc://open/<工作區>/<頁面>` 連結由 main process 轉成 hash。
// ID 只在這台裝置上有意義：工作區 ID 是本地的（加入同一個 Relay 工作區的每台裝置各自不同）。

export interface Route {
  workspace: string
  doc: string | null
  row: string | null
}

/** 外部連結的 scheme（桌面版註冊給系統）。 */
export const APP_SCHEME = 'share-doc'

const ID = /^[A-Za-z0-9_:-]{1,128}$/

export function formatRoute(r: Route): string {
  let s = `#/${encodeURIComponent(r.workspace)}`
  if (r.doc) {
    s += `/${encodeURIComponent(r.doc)}`
    if (r.row) s += `/${encodeURIComponent(r.row)}`
  }
  return s
}

/** 解析 `#/<工作區>/<頁面>/<資料列>`；不是路由的 hash（例如空的）回傳 null。 */
export function parseRoute(hash: string): Route | null {
  const m = /^#\/(.*)$/.exec(hash)
  if (!m) return null
  let parts: string[]
  try {
    parts = m[1]!.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
  const [workspace, doc, row] = parts
  if (!workspace || !ID.test(workspace) || parts.length > 3) return null
  if (doc !== undefined && !ID.test(doc)) return null
  if (row !== undefined && !ID.test(row)) return null
  return { workspace, doc: doc ?? null, row: row ?? null }
}

/** `share-doc://open/<工作區>/<頁面>/<資料列>` → hash；不是的話回傳 null。 */
export function appLinkToHash(url: string): string | null {
  const prefix = `${APP_SCHEME}://open/`
  if (!url.startsWith(prefix)) return null
  const hash = `#/${url.slice(prefix.length).replace(/[?#].*$/, '')}`
  const r = parseRoute(hash)
  return r ? formatRoute(r) : null
}

/** 給別的地方用的連結：桌面版是 `share-doc://open/…`，Web 版是目前的網址換上這個 hash。 */
export function externalLink(platform: 'desktop' | 'web', r: Route): string {
  const hash = formatRoute(r)
  if (platform === 'desktop') return `${APP_SCHEME}://open/${hash.slice(2)}`
  return `${location.origin}${location.pathname}${location.search}${hash}`
}
