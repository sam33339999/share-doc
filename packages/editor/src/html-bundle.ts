// HTML 頁面附帶的檔案（一包 HTML + CSS + JS + 圖片）怎麼在沙盒裡跑起來。
//
// 沙盒是不透明來源、不能連網，裡面沒有「檔案」：`<script src="app.js">` 這種相對路徑載不到。做法：
// 1. App 這邊（這個檔案）把每個檔案編號，HTML、CSS、JS 裡指到這包檔案的地方換成佔位字串 `sd-asset://<編號>/`。
// 2. 檔案和改寫過的 HTML 一起用 postMessage 送進沙盒；外殼（html-sandbox.ts）在沙盒裡替每個檔案建 blob: 網址，
//    把佔位字串換成網址，再寫入 HTML。blob: 網址只在建立它的來源有效，所以一定要在沙盒裡建。
// 3. HTML 最前面插一段 script（`preludeScript`），處理執行時才決定的路徑：fetch、XHR、`img.src = …`、
//    `setAttribute('src', …)`、`new Worker(…)`，以及點連結換到這包裡的另一頁（請 App 換頁）。
//
// ES module：blob: 網址不能當相對路徑的基準，`import './x.js'` 會解析失敗。所以把這包裡的相對 import 改成
// `sd-bundle/<路徑>`，再用 import map 對到 blob: 網址（這樣不用管載入順序，循環 import 也沒問題）。
//
// 做不到的：JS 裡自己用字串組出來的路徑（除了上面那幾種入口）、`history.pushState` 的路由（沙盒不能改網址，用 hash 路由）。
import { SANDBOX_NAVIGATE } from './html-sandbox'

export interface BundleFile {
  mime: string
  data: Uint8Array
}

/** 送進沙盒的一個檔案。`data` 是字串時裡面有佔位字串，外殼換成網址後才建 blob。 */
export interface BundleAsset {
  key: number
  mime: string
  data: Uint8Array | string
}

export interface PreparedBundle {
  /** 入口那一頁的路徑；`/` 開頭的路徑在最上層找不到時，改從入口所在的資料夾找。 */
  entry: string
  /** 路徑 → 編號。 */
  keys: Map<string, number>
  /** 依相依順序排好（被引用的在前面），外殼照順序建網址。 */
  assets: BundleAsset[]
}

export interface BundleRender {
  html: string
  assets: BundleAsset[]
}

export const assetPlaceholder = (key: number) => `sd-asset://${key}/`
const PLACEHOLDER = /sd-asset:\/\/(\d+)\//g
const MODULE_PREFIX = 'sd-bundle/'

const ext = (path: string) => {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const i = name.lastIndexOf('.')
  return i <= 0 ? '' : name.slice(i + 1).toLowerCase()
}
const isScript = (path: string) => ['js', 'mjs'].includes(ext(path))
const isStyle = (path: string) => ext(path) === 'css'
const isPage = (path: string) => ['html', 'htm'].includes(ext(path))
const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')

function join(dir: string, ref: string): string | null {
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

const EXTERNAL = /^([a-z][a-z0-9+.-]*:|\/\/|#)/i

/** 把 HTML、CSS、JS 裡寫的路徑對到這包裡的檔案。外部網址、`#`、找不到的回傳 null。 */
function locate(ref: string, dir: string, root: string, has: (path: string) => boolean): { path: string; hash: string } | null {
  const r = ref.trim()
  if (!r || EXTERNAL.test(r)) return null
  const m = /^([^?#]*)(?:\?[^#]*)?(#.*)?$/.exec(r)!
  let p = m[1]!
  try {
    p = decodeURIComponent(p)
  } catch {
    // 不是合法的 % 編碼：照原樣找
  }
  for (const d of p.startsWith('/') ? [...new Set(['', root])] : [dir]) {
    const full = join(d, p)
    if (full && has(full)) return { path: full, hash: m[2] ?? '' }
  }
  return null
}

type Resolve = (ref: string) => string | null

const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/g
const CSS_IMPORT = /(@import\s+)(?:"([^"]+)"|'([^']+)')/g

/** CSS 裡的 `url(…)` 和 `@import "…"`。 */
export function rewriteCss(css: string, resolve: Resolve): string {
  return css
    .replace(CSS_URL, (all, a?: string, b?: string, c?: string) => {
      const to = resolve(a ?? b ?? c ?? '')
      return to ? `url("${to}")` : all
    })
    .replace(CSS_IMPORT, (all, head: string, a?: string, b?: string) => {
      const to = resolve(a ?? b ?? '')
      return to ? `${head}"${to}"` : all
    })
}

const JS_STATIC = /(\bfrom\s*|\bimport\s*)(["'])([^"'\n]+)\2/g
const JS_DYNAMIC = /(\bimport\s*\(\s*)(["'])([^"'\n]+)\2(\s*\))/g
const JS_META_URL = /new\s+URL\s*\(\s*(["'])([^"'\n]+)\1\s*,\s*import\.meta\.url\s*\)/g
const RELATIVE = /^(\.\.?\/|\/)/

/**
 * JS 裡的 `import … from './x.js'`、`import('./x.js')`（改成 import map 的名稱）和 `new URL('./x.png', import.meta.url)`（改成網址）。
 * 用正規表示式找，不是真的解析：只有對得到這包裡的檔案時才改，所以字串、註解裡剛好長得像的不會被改壞。
 */
export function rewriteJs(js: string, module: Resolve, asset: Resolve): string {
  const spec = (s: string) => (RELATIVE.test(s) ? module(s) : null)
  return js
    .replace(JS_STATIC, (all, head: string, _q: string, s: string) => {
      const to = spec(s)
      return to ? head + JSON.stringify(to) : all
    })
    .replace(JS_DYNAMIC, (all, head: string, _q: string, s: string, tail: string) => {
      const to = spec(s)
      return to ? head + JSON.stringify(to) + tail : all
    })
    .replace(JS_META_URL, (all, _q: string, s: string) => {
      const to = asset(s)
      return to ? `new URL(${JSON.stringify(to)})` : all
    })
}

function resolvers(dir: string, root: string, keys: Map<string, number>) {
  const has = (p: string) => keys.has(p)
  const asset: Resolve = (ref) => {
    const l = locate(ref, dir, root, has)
    return l ? assetPlaceholder(keys.get(l.path)!) + l.hash : null
  }
  const module: Resolve = (ref) => {
    const l = locate(ref, dir, root, (p) => keys.has(p) && isScript(p))
    return l ? MODULE_PREFIX + l.path : null
  }
  return { asset, module }
}

/**
 * 整包檔案處理一次（CSS、JS 的改寫）。檔案沒變就可以一直重用，只有 HTML 每次重新產生。
 * `files` 不包含入口那一頁（它是正文）。
 */
export function prepareBundle(files: Map<string, BundleFile>, entry: string): PreparedBundle {
  const paths = [...files.keys()].sort()
  const keys = new Map(paths.map((p, i) => [p, i]))
  const root = dirOf(entry)
  const decoder = new TextDecoder()
  const byKey = new Map<number, BundleAsset>()
  for (const path of paths) {
    const f = files.get(path)!
    const key = keys.get(path)!
    let data: Uint8Array | string = f.data
    if (isStyle(path) || isScript(path)) {
      const { asset, module } = resolvers(dirOf(path), root, keys)
      const before = decoder.decode(f.data)
      const after = isStyle(path) ? rewriteCss(before, asset) : rewriteJs(before, module, asset)
      if (after !== before) data = after
    }
    byKey.set(key, { key, mime: f.mime, data })
  }
  // 被引用的排在前面（外殼照順序建網址）；互相引用的話後面那個的佔位字串會是空的
  const assets: BundleAsset[] = []
  const state = new Map<number, 'visiting' | 'done'>()
  const visit = (key: number) => {
    if (state.has(key)) return
    state.set(key, 'visiting')
    const a = byKey.get(key)!
    if (typeof a.data === 'string') for (const m of a.data.matchAll(PLACEHOLDER)) if (byKey.has(Number(m[1]))) visit(Number(m[1]))
    state.set(key, 'done')
    assets.push(a)
  }
  for (const key of byKey.keys()) visit(key)
  return { entry, keys, assets }
}

/** 這包裡可以換過去的頁面（入口和其他 HTML）。 */
export function isBundlePage(bundle: PreparedBundle, path: string): boolean {
  return path === bundle.entry || (bundle.keys.has(path) && isPage(path))
}

const inScript = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c')

/** 插在 HTML 最前面的 script：見檔案開頭的第 3 點。 */
export function preludeScript(bundle: PreparedBundle, page: string, hash = ''): string {
  const files: Record<string, string> = {}
  for (const [path, key] of bundle.keys) files[path] = assetPlaceholder(key)
  return `(function () {
  var F = ${inScript(files)}, DIR = ${inScript(dirOf(page))}, ROOT = ${inScript(dirOf(bundle.entry))}, ENTRY = ${inScript(bundle.entry)}, HASH = ${inScript(hash)}
  var BASE = location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '')
  var own = Object.prototype.hasOwnProperty
  var EXT = /^([a-z][a-z0-9+.-]*:|\\/\\/|#)/i
  function join(dir, ref) {
    var out = dir ? dir.split('/') : [], segs = ref.split('/')
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i]
      if (!s || s === '.') continue
      if (s === '..') { if (!out.length) return null; out.pop() } else out.push(s)
    }
    return out.join('/')
  }
  function locate(ref) {
    if (typeof ref !== 'string' || !ref) return null
    var dirs
    if (ref.indexOf(BASE) === 0) { ref = ref.slice(BASE.length); dirs = [DIR, '', ROOT] }
    else if (EXT.test(ref)) return null
    else if (ref.charAt(0) === '/') dirs = ['', ROOT]
    else dirs = [DIR]
    var m = /^([^?#]*)(?:\\?[^#]*)?(#.*)?$/.exec(ref), p = m[1]
    try { p = decodeURIComponent(p) } catch (e) {}
    for (var i = 0; i < dirs.length; i++) {
      var full = join(dirs[i], p)
      if (full && (own.call(F, full) || full === ENTRY)) return { path: full, hash: m[2] || '' }
    }
    return null
  }
  function url(ref) {
    var l = locate(typeof ref === 'string' ? ref : ref && ref.href ? String(ref.href) : '')
    return l && own.call(F, l.path) ? F[l.path] + l.hash : null
  }
  var fetch0 = window.fetch
  if (fetch0) window.fetch = function (input, init) { return fetch0.call(this, url(input) || input, init) }
  var open0 = XMLHttpRequest.prototype.open
  XMLHttpRequest.prototype.open = function () { var a = [].slice.call(arguments); a[1] = url(a[1]) || a[1]; return open0.apply(this, a) }
  function patch(ctor, prop) {
    var proto = ctor && ctor.prototype, d = proto && Object.getOwnPropertyDescriptor(proto, prop)
    if (!d || !d.set) return
    Object.defineProperty(proto, prop, { configurable: true, enumerable: d.enumerable, get: d.get, set: function (v) { d.set.call(this, url(String(v)) || v) } })
  }
  patch(window.HTMLImageElement, 'src'); patch(window.HTMLScriptElement, 'src'); patch(window.HTMLMediaElement, 'src')
  patch(window.HTMLSourceElement, 'src'); patch(window.HTMLLinkElement, 'href'); patch(window.HTMLVideoElement, 'poster')
  var setAttribute0 = Element.prototype.setAttribute
  Element.prototype.setAttribute = function (name, value) {
    var n = String(name).toLowerCase()
    if ((n === 'src' || n === 'href' || n === 'poster') && !/^(a|area)$/i.test(this.tagName)) value = url(String(value)) || value
    return setAttribute0.call(this, name, value)
  }
  var Worker0 = window.Worker
  if (Worker0) {
    window.Worker = function (u, o) { return new Worker0(url(u) || u, o) }
    window.Worker.prototype = Worker0.prototype
  }
  document.addEventListener('click', function (e) {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey) return
    var a = e.target && e.target.closest ? e.target.closest('a[href],area[href]') : null
    if (!a) return
    var raw = a.getAttribute('href') || '', l = locate(raw)
    if (!l) { if (raw && !EXT.test(raw)) e.preventDefault(); return }
    if (l.path === ENTRY || /\\.html?$/i.test(l.path)) {
      e.preventDefault()
      parent.postMessage({ type: '${SANDBOX_NAVIGATE}', path: l.path, hash: l.hash }, '*')
    } else setAttribute0.call(a, 'href', F[l.path] + l.hash)
  })
  if (HASH.length > 1) document.addEventListener('DOMContentLoaded', function () {
    var el = document.getElementById(decodeURIComponent(HASH.slice(1)))
    if (el) el.scrollIntoView()
  })
})()`
}

const URL_ATTRS: [selector: string, attr: string][] = [
  ['script[src]', 'src'], ['link[href]', 'href'], ['img[src]', 'src'], ['source[src]', 'src'], ['video[src]', 'src'], ['audio[src]', 'src'],
  ['track[src]', 'src'], ['video[poster]', 'poster'], ['input[src]', 'src'], ['image[href]', 'href'], ['use[href]', 'href'],
]

/**
 * 產生這包裡某一頁要寫進沙盒的 HTML：`page` 是那一頁的路徑，`html` 是它的原始碼。
 * 要在有 DOMParser 的地方（瀏覽器）呼叫；DOMParser 解析出來的文件不會執行 script、也不會載入資源。
 */
export function renderBundlePage(bundle: PreparedBundle, page: string, html: string, hash = ''): BundleRender {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const { asset, module } = resolvers(dirOf(page), dirOf(bundle.entry), bundle.keys)
  doc.querySelectorAll('base').forEach((el) => el.remove())
  for (const [selector, attr] of URL_ATTRS) {
    doc.querySelectorAll(selector).forEach((el) => {
      const to = asset(el.getAttribute(attr) ?? '')
      if (!to) return
      el.setAttribute(attr, to)
      // 內容可能被改寫過（CSS、JS），原本的雜湊對不上；blob: 也不需要 CORS
      el.removeAttribute('integrity')
      el.removeAttribute('crossorigin')
    })
  }
  doc.querySelectorAll('img[srcset], source[srcset]').forEach((el) => {
    const parts = (el.getAttribute('srcset') ?? '').split(',').map((part) => {
      const [u = '', ...rest] = part.trim().split(/\s+/)
      return [asset(u) ?? u, ...rest].join(' ')
    })
    el.setAttribute('srcset', parts.join(', '))
  })
  doc.querySelectorAll('style').forEach((el) => {
    el.textContent = rewriteCss(el.textContent ?? '', asset)
  })
  doc.querySelectorAll('[style]').forEach((el) => {
    const css = el.getAttribute('style') ?? ''
    if (css.includes('url(')) el.setAttribute('style', rewriteCss(css, asset))
  })
  // 頁面自己的 import map 併進我們的（一頁只能有一個）
  const imports: Record<string, string> = {}
  for (const [path, key] of bundle.keys) if (isScript(path)) imports[MODULE_PREFIX + path] = assetPlaceholder(key)
  let scopes: unknown
  doc.querySelectorAll('script[type="importmap"]').forEach((el) => {
    try {
      const map = JSON.parse(el.textContent ?? '') as { imports?: Record<string, unknown>; scopes?: unknown }
      for (const [name, to] of Object.entries(map.imports ?? {})) if (typeof to === 'string') imports[name] = asset(to) ?? to
      scopes ??= map.scopes
    } catch {
      // 壞掉的 import map：當作沒有
    }
    el.remove()
  })
  doc.querySelectorAll('script:not([src])').forEach((el) => {
    const type = (el.getAttribute('type') ?? '').toLowerCase()
    if (type && type !== 'module' && !type.includes('javascript')) return
    const before = el.textContent ?? ''
    const after = rewriteJs(before, module, asset)
    if (after !== before) el.textContent = after
  })
  const head: Element[] = []
  const prelude = doc.createElement('script')
  prelude.textContent = preludeScript(bundle, page, hash)
  head.push(prelude)
  if (Object.keys(imports).length) {
    const map = doc.createElement('script')
    map.setAttribute('type', 'importmap')
    map.textContent = inScript(scopes ? { imports, scopes } : { imports })
    head.push(map)
  }
  doc.head.prepend(...head)
  return { html: (doc.doctype ? '<!DOCTYPE html>\n' : '') + doc.documentElement.outerHTML, assets: bundle.assets }
}
