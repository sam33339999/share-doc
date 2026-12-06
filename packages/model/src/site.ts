// HTML 頁面附帶的檔案（上傳一包 zip：HTML + CSS + JS + 圖片…）。
//
// HTML 頁面 Doc 的 `site` Map 有一個 key `bundle`：`{ entry, files: { 路徑: { id, mime, size } } }`。
// - `entry`：入口那一頁在這包裡的路徑（例如 `dist/index.html`）。入口的原始碼就是正文（`body`），不在 `files` 裡，
//   所以還是可以共編、看版本歷史、被搜尋；舊版的 App 也看得到（只是相對路徑的檔案載不到）。
// - `files`：其他檔案，內容是 blob（`id` 是 blob ID）。路徑相對於 zip 的最上層，用 `/` 分隔。
// 整份是一個值：重新上傳就是整個換掉，不會跟別人同時上傳的清單混在一起。
// Rust 端：blob 回收（crates/core/src/gc.rs 的 MAP_ROOTS）和匯出／匯入（transfer.rs）也認得這個結構。
import type * as Y from 'yjs'

export const SITE_ROOT = 'site'
const BUNDLE = 'bundle'

export interface SiteFile {
  /** blob ID。 */
  id: string
  mime: string
  size: number
}

export interface Site {
  entry: string
  files: Record<string, SiteFile>
}

/** 一包最多幾個檔案、解開後最多多大（擋 zip 炸彈，也免得一頁拖垮同步）。 */
export const SITE_MAX_FILES = 2000
export const SITE_MAX_BYTES = 100 * 1024 * 1024

/** 整理路徑：`\` 換成 `/`，拿掉 `.` 和空的段落。有 `..`（跑到這包外面）回傳 null。 */
export function normalizeSitePath(path: string): string | null {
  const out: string[] = []
  for (const seg of path.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') return null
    out.push(seg)
  }
  return out.length ? out.join('/') : null
}

export function siteDir(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}

/** 從 `dir` 解析相對路徑 `ref`（已經去掉 `?`、`#`，不是 `/` 開頭）。跑到這包外面回傳 null。 */
export function joinSitePath(dir: string, ref: string): string | null {
  const out = dir ? dir.split('/') : []
  for (const seg of ref.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (!out.length) return null
      out.pop()
    } else out.push(seg)
  }
  return out.length ? out.join('/') : null
}

function validFile(v: unknown): v is SiteFile {
  const f = v as SiteFile | null
  return !!f && typeof f === 'object' && typeof f.id === 'string' && /^[0-9a-f]{64}$/.test(f.id) && typeof f.mime === 'string' && typeof f.size === 'number'
}

/** 讀出這一頁附帶的檔案；沒有（一般的 HTML 頁面）或格式不對回傳 null。 */
export function readSite(doc: Y.Doc): Site | null {
  const raw = doc.getMap(SITE_ROOT).get(BUNDLE) as { entry?: unknown; files?: unknown } | undefined
  if (!raw || typeof raw !== 'object' || typeof raw.entry !== 'string' || !raw.files || typeof raw.files !== 'object') return null
  const entry = normalizeSitePath(raw.entry)
  if (!entry) return null
  const files: Record<string, SiteFile> = {}
  for (const [path, f] of Object.entries(raw.files as Record<string, unknown>)) {
    const p = normalizeSitePath(path)
    if (p && p !== entry && validFile(f)) files[p] = { id: f.id, mime: f.mime, size: f.size }
  }
  return { entry, files }
}

/** 寫入（整個換掉）或清掉（null）這一頁附帶的檔案。 */
export function writeSite(doc: Y.Doc, site: Site | null) {
  const m = doc.getMap(SITE_ROOT)
  if (site) m.set(BUNDLE, { entry: site.entry, files: site.files })
  else m.delete(BUNDLE)
}

const MIME: Record<string, string> = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
  json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', xml: 'application/xml', yaml: 'text/yaml', yml: 'text/yaml',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  ico: 'image/x-icon', bmp: 'image/bmp',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm',
  wasm: 'application/wasm', pdf: 'application/pdf',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', glsl: 'text/plain', vert: 'text/plain', frag: 'text/plain',
}

export function siteExt(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const i = name.lastIndexOf('.')
  return i <= 0 ? '' : name.slice(i + 1).toLowerCase()
}

/** 依副檔名決定 MIME（瀏覽器載入 script、樣式時會看）。認不得的是 application/octet-stream。 */
export function siteMime(path: string): string {
  return MIME[siteExt(path)] ?? 'application/octet-stream'
}

export const isSiteHtml = (path: string) => ['html', 'htm'].includes(siteExt(path))
export const isSiteScript = (path: string) => ['js', 'mjs'].includes(siteExt(path))
export const isSiteStyle = (path: string) => siteExt(path) === 'css'

/** 可以當文字看的檔案（檔案清單裡點開看原始碼、MCP 讀內容）。 */
export function isSiteText(path: string): boolean {
  const mime = siteMime(path)
  return mime.startsWith('text/') || mime.endsWith('json') || mime === 'application/xml' || mime === 'image/svg+xml'
}

/** 多大的 script、樣式當成函式庫（自己寫的很少超過這個大小；打包過的也算）。 */
export const SITE_VENDOR_BYTES = 150 * 1024
const VENDOR_DIRS = new Set(['node_modules', 'vendor', 'vendors', 'lib', 'libs', 'third_party', 'third-party', 'bower_components'])

/**
 * 是不是函式庫或產生出來的檔案（React、three.js、打包後的 chunk、source map）：檔案清單裡標出來，
 * 給 AI 的內容只列檔名不放內容。用路徑和大小判斷，不讀內容。
 */
export function isSiteVendor(path: string, size: number): boolean {
  const segs = path.toLowerCase().split('/')
  const name = segs.pop()!
  if (segs.some((s) => VENDOR_DIRS.has(s))) return true
  if (name.endsWith('.map') || /[.-]min\.(js|css|mjs)$/.test(name)) return true
  return (isSiteScript(path) || isSiteStyle(path) || siteExt(path) === 'json') && size > SITE_VENDOR_BYTES
}

const JUNK = /(^|\/)(__MACOSX\/|\.DS_Store$|Thumbs\.db$|desktop\.ini$|\.git\/)/

/**
 * 整理 zip 裡的路徑：拿掉資料夾項目和系統產生的雜檔、不合法的路徑；整包外面多包一層資料夾時把那一層拿掉。
 * 回傳「原本的路徑 → 整理後的路徑」。
 */
export function cleanSitePaths(paths: string[]): Map<string, string> {
  const kept: [string, string][] = []
  for (const raw of paths) {
    if (raw.endsWith('/') || raw.endsWith('\\')) continue
    const p = normalizeSitePath(raw)
    if (!p || JUNK.test(p)) continue
    kept.push([raw, p])
  }
  // 只有一個最上層資料夾、而且沒有檔案直接放在最上層：那一層是包裝，拿掉
  for (;;) {
    const tops = new Set(kept.map(([, p]) => p.split('/')[0]!))
    if (tops.size !== 1 || kept.some(([, p]) => !p.includes('/'))) break
    const cut = [...tops][0]!.length + 1
    for (const k of kept) k[1] = k[1].slice(cut)
  }
  return new Map(kept)
}

/**
 * 這包裡可以當入口的 HTML，最可能的排第一個：
 * index.html（越淺越前面）→ 其他 HTML（越淺越前面）；同一層照路徑排。沒有 HTML 回傳空陣列。
 */
export function siteEntryCandidates(paths: string[]): string[] {
  const depth = (p: string) => p.split('/').length
  const isIndex = (p: string) => /^index\.html?$/i.test(p.slice(p.lastIndexOf('/') + 1))
  return paths
    .filter(isSiteHtml)
    .sort((a, b) => Number(isIndex(b)) - Number(isIndex(a)) || depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0))
}
