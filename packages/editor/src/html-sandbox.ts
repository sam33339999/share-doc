// HTML 頁面的沙盒。
//
// HTML 頁面的內容（可能是別人或 LLM 寫的）不能在 App 本身的網頁裡執行，所以放在
// `<iframe sandbox="allow-scripts …">`（沒有 allow-same-origin）裡：它的來源是不透明的（opaque origin），
// 讀不到 App 的 DOM、localStorage、IndexedDB、cookie，也不能叫 Host API。
//
// 不能用 srcdoc：srcdoc 的文件會繼承 App 的 CSP（`script-src 'self'`），裡面的 script 都不會跑。
// 改成載入一個固定的外殼頁（`sandbox.html`，有它自己的 CSP），外殼收到 postMessage 送來的 HTML 後用 document.write 換掉自己。
// document.open 不會換掉文件的 CSP，所以外殼的 CSP 也管得到寫進去的內容。
//
// 外殼有兩個版本：
// - `sandbox.html`：不能連網路（只能用內嵌的 CSS、JS 和 data: 圖片），預設用這個。離線也能看，也不會被追蹤看了沒有
// - `sandbox-net.html`：可以載入 https 的資源（CDN 的 script、圖片、字型）、fetch；要在那台裝置上手動打開
//
// 外殼由兩個 App 的 Vite 設定產生（`sandboxShellPlugin`），所以這個檔案不能 import 只在瀏覽器裡有的東西。

export const SANDBOX_FILES = { offline: 'sandbox.html', network: 'sandbox-net.html' } as const
export type SandboxNetwork = keyof typeof SANDBOX_FILES

/** iframe 的 sandbox 屬性。不要加 allow-same-origin（加了就跟 App 同一個來源，沙盒就沒用了）和 allow-top-navigation。 */
export const SANDBOX_FLAGS = 'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox'

/**
 * 外殼送給 App 的「準備好了」訊息，App 回 `{ type: SANDBOX_RENDER, html, measure? }`。
 * `measure` 為 true 時（嵌入在筆記裡、高度跟著內容），外殼寫入內容後持續回報內容的高度 `{ type: SANDBOX_HEIGHT, height }`。
 * 高度是頁面自己（不受信任）回報的數字，App 只拿來設定框的高度，而且有上下限。
 */
export const SANDBOX_READY = 'sd-sandbox-ready'
export const SANDBOX_RENDER = 'sd-sandbox-render'
export const SANDBOX_HEIGHT = 'sd-sandbox-height'
/**
 * 附帶檔案的頁面（見 html-bundle.ts）：render 多帶 `assets: { key, mime, data }[]`，外殼照順序替每個檔案建 blob: 網址，
 * 把 HTML 和文字檔裡的佔位字串 `sd-asset://<key>/` 換成網址。blob: 網址只在建立它的來源有效，所以要在這裡建。
 * 點了連到這包裡另一頁的連結時，頁面送 `{ type: SANDBOX_NAVIGATE, path, hash }` 請 App 換頁（App 要檢查 path 是不是這包裡的頁面）。
 */
export const SANDBOX_NAVIGATE = 'sd-sandbox-navigate'

const INLINE = "'unsafe-inline' 'unsafe-eval'"

/** 外殼的 CSP。 */
export function sandboxCsp(network: SandboxNetwork): string {
  const net = network === 'network'
  return [
    "default-src 'none'",
    `script-src ${INLINE} data: blob:${net ? ' https:' : ''}`,
    `style-src 'unsafe-inline' data: blob:${net ? ' https:' : ''}`,
    `img-src data: blob:${net ? ' https:' : ''}`,
    `media-src data: blob:${net ? ' https:' : ''}`,
    `font-src data: blob:${net ? ' https:' : ''}`,
    // blob:：附帶檔案的頁面用 fetch 讀自己那包裡的檔案（不是網路）
    `connect-src blob:${net ? ' https: wss:' : ''}`,
    `worker-src blob: data:`,
    `form-action ${net ? 'https:' : "'none'"}`,
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ')
}

/** 外殼頁的 HTML。 */
export function sandboxShell(network: SandboxNetwork): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${sandboxCsp(network)}">
<meta name="referrer" content="no-referrer">
<script>
addEventListener('message', function onMessage(e) {
  if (e.source !== parent || !e.data || e.data.type !== '${SANDBOX_RENDER}' || typeof e.data.html !== 'string') return
  removeEventListener('message', onMessage)
  var html = e.data.html
  if (Array.isArray(e.data.assets)) {
    var urls = {}
    var fill = function (s) { return s.replace(/sd-asset:\\/\\/(\\d+)\\//g, function (_, k) { return urls[k] || '' }) }
    e.data.assets.forEach(function (a) {
      urls[a.key] = URL.createObjectURL(new Blob([typeof a.data === 'string' ? fill(a.data) : a.data], { type: a.mime }))
    })
    html = fill(html)
  }
  document.open()
  document.write(html)
  document.close()
  if (e.data.measure) measure()
})
// 內容的高度：<html> 的高度跟視窗無關（scrollHeight 至少是視窗高度，框就縮不回來）。
// document.open 之後 window 還是同一個，ResizeObserver 不是事件監聽，不會被清掉
function measure() {
  var last = -1
  function report() {
    var h = Math.ceil(document.documentElement.getBoundingClientRect().height)
    if (h === last) return
    last = h
    parent.postMessage({ type: '${SANDBOX_HEIGHT}', height: h }, '*')
  }
  var ro = new ResizeObserver(report)
  ro.observe(document.documentElement)
  if (document.body) ro.observe(document.body)
  report()
}
parent.postMessage({ type: '${SANDBOX_READY}' }, '*')
</script>
</head>
<body></body>
</html>
`
}

/** 外殼的網址：跟 App 的 index.html 放在同一個目錄（路由在 hash 裡，所以用目前的網址當基準就好）。 */
export function sandboxUrl(network: SandboxNetwork, base: string): string {
  return new URL(SANDBOX_FILES[network], base).href
}

/** 給兩個 App 的 Vite 設定用：開發時由 dev server 提供，建置時輸出到 index.html 旁邊。型別寫成結構型別，不用依賴 vite。 */
export function sandboxShellPlugin() {
  const files = Object.entries(SANDBOX_FILES).map(([network, name]) => ({ name, source: sandboxShell(network as SandboxNetwork) }))
  return {
    name: 'sd-sandbox-shell',
    configureServer(server: { middlewares: { use: (fn: (req: { url?: string }, res: { setHeader: (k: string, v: string) => void; end: (s: string) => void }, next: () => void) => void) => void } }) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? '').split('?')[0]!.replace(/^.*\//, '')
        const f = files.find((x) => x.name === path)
        if (!f) return next()
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.end(f.source)
      })
    },
    generateBundle(this: { emitFile: (f: { type: 'asset'; fileName: string; source: string }) => void }) {
      for (const f of files) this.emitFile({ type: 'asset', fileName: f.name, source: f.source })
    },
  }
}
