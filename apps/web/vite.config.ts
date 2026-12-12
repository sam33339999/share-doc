import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { sandboxShellPlugin } from '../../packages/editor/src/html-sandbox'

// App 版本號（跟根目錄 package.json 同步，見 scripts/version.mjs）；建置時寫進前端。
const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version

const csp: Plugin = {
  name: 'sd-csp',
  apply: 'build',
  transformIndexHtml(html: string) {
    const policy = [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'", // 載入 wasm 需要
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' blob: data:",
      "font-src 'self' data:",
      "connect-src 'self' ws: wss: http: https:", // 同步：使用者自己設定的 Relay（WebSocket + 圖片的 HTTP）；GitHub API
      "object-src 'none'",
      "base-uri 'none'",
      "frame-src 'self'", // HTML 頁面的沙盒外殼（sandbox.html）；也擋住沙盒裡的頁面自己導覽到外面的網站
    ].join('; ')
    return html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`)
  },
}

/** 延後載入、但離線時也要能用的部分（其他延後載入的檔案第一次用到時才進快取，見 sw.template.js）。 */
const PRECACHE_LAZY = /^assets\/(DatabasePage|pele)-/
/** 字型只先抓拉丁字母的（中文用系統字型）。 */
const PRECACHE_ASSET = /\.(css|wasm)$|geist-latin-wght[^/]*\.woff2$|^sandbox(-net)?\.html$/

interface BundleFile {
  type: 'chunk' | 'asset'
  fileName: string
  isEntry?: boolean
  imports?: string[]
}

/** 產生 /sw.js：讓裝到主畫面的 Web 版離線也打得開。預先快取首頁、主程式和它直接用到的檔案、樣式、wasm、public/ 裡的圖示。 */
const pwa: Plugin = {
  name: 'sd-pwa',
  apply: 'build',
  generateBundle(_options, bundle) {
    const files = bundle as unknown as Record<string, BundleFile>
    const list = new Set<string>(['/'])
    const addChunk = (name: string) => {
      const f = files[name]
      if (!f || list.has(`/${name}`)) return
      list.add(`/${name}`)
      for (const dep of f.imports ?? []) addChunk(dep)
    }
    for (const f of Object.values(files)) {
      if (f.type === 'chunk' ? f.isEntry || PRECACHE_LAZY.test(f.fileName) : false) addChunk(f.fileName)
      else if (f.type === 'asset' && PRECACHE_ASSET.test(f.fileName)) list.add(`/${f.fileName}`)
    }
    for (const name of readdirSync('public')) list.add(`/${name}`)
    const precache = [...list].sort()
    const hash = createHash('sha256').update(version).update(JSON.stringify(precache)).digest('hex').slice(0, 12)
    const source = readFileSync('sw.template.js', 'utf8')
      .replace('const PRECACHE = __SD_PRECACHE__', `const PRECACHE = ${JSON.stringify(precache)}`)
      .replace("const CACHE = 'sd-__SD_VERSION__'", `const CACHE = ${JSON.stringify(`sd-${hash}`)}`)
    if (source.includes('= __SD_PRECACHE__') || source.includes("'sd-__SD_VERSION__'")) throw new Error('sw.template.js：佔位字串沒有換到')
    this.emitFile({ type: 'asset', fileName: 'sw.js', source })
  },
}

export default defineConfig({
  plugins: [react(), tailwindcss(), csp, sandboxShellPlugin(), pwa],
  define: { __SD_VERSION__: JSON.stringify(version) },
  build: { target: 'es2023' },
})
