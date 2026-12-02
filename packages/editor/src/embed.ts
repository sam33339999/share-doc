// 嵌入頁面：`![[HTML 頁面]]`、`![[HTML 頁面|400]]`（`|` 後面的數字是高度，px）。
// 這裡只產生外框（標題列 + 放內容的空盒子）；內容由呼叫端用 `mountEmbed` 掛上去（app-shell 在沙盒裡顯示那一頁），
// 預覽（render.ts）和混合模式（live-preview.ts）用同一份外框，兩邊看起來一樣。

/** 掛上嵌入的內容（`el` 是放內容的盒子）。回傳清除函式。 */
export type MountEmbed = (el: HTMLElement, target: string) => () => void

export const DEFAULT_EMBED_HEIGHT = 360
const MIN_HEIGHT = 80
const MAX_HEIGHT = 4000

/** 找 `![[…]]`（g 旗標，給 matchAll 用）。 */
export const EMBED_RE = /!\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/g
/** 從字串開頭比對一個 `![[…]]`。 */
export const EMBED_AT = /^!\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/

export interface Embed {
  target: string
  height: number
}

/** `![[目標|參數]]` 的兩個捕捉群組 → 目標和高度（參數不是數字就用預設高度）。 */
export function parseEmbed(target: string, param: string | undefined): Embed {
  const n = param && /^\s*\d+\s*$/.test(param) ? Number(param) : DEFAULT_EMBED_HEIGHT
  return { target: target.trim(), height: Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, n)) }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** 外框的 HTML：都用 span（會出現在段落裡），樣式上是區塊。標題是 `[[連結]]`，點了打開那一頁。 */
export function embedHtml({ target, height }: Embed): string {
  return (
    `<span class="sd-embed" data-embed="${esc(target)}" data-height="${height}" data-testid="embed">` +
    `<span class="sd-embed-head"><a class="sd-wikilink" href="#" data-wikilink="${esc(target)}">${esc(target)}</a></span>` +
    `<span class="sd-embed-content" style="height: ${height}px"></span>` +
    `</span>`
  )
}

/** 在外框（`.sd-embed`）裡掛上內容。沒有 mount（例如測試）就留著空盒子。 */
export function mountEmbedIn(el: HTMLElement, mount: MountEmbed | undefined): () => void {
  const box = el.querySelector<HTMLElement>(':scope > .sd-embed-content')
  if (!mount || !box || el.dataset.embed === undefined) return () => {}
  return mount(box, el.dataset.embed)
}
