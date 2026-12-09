import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sandboxShellPlugin } from '../../packages/editor/src/html-sandbox'

// App 版本號（跟根目錄 package.json 同步，見 scripts/version.mjs）；建置時寫進前端。
const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version

// 正式版才加 CSP（開發模式的 HMR 需要 inline script）。
const csp: Plugin = {
  name: 'sd-csp',
  apply: 'build',
  transformIndexHtml(html: string) {
    const policy = [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval'", // wasm：pdf.js 解掃描版 PDF 常見的 JBIG2、JPEG 2000 圖片
      "style-src 'self' 'unsafe-inline'", // CodeMirror 會動態插入樣式
      "img-src 'self' blob: data:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-src 'self'", // HTML 頁面的沙盒外殼（sandbox.html）；也擋住沙盒裡的頁面自己導覽到外面的網站
    ].join('; ')
    return html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`)
  },
}

// pdf.js 附的字元對照表（中日韓的 PDF 常常不內嵌）、標準字型、圖片解碼器、色彩描述檔：放到 index.html 旁邊的 `pdfjs/`，
// 閱讀器從那裡讀（packages/app-shell/src/books.ts 的 pdfAssetsUrl）。開發時由 dev server 提供。
const PDF_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs']
const pdfAssets = (): Plugin => {
  const root = join(__dirname, '../../packages/media/node_modules/pdfjs-dist')
  return {
    name: 'sd-pdf-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const m = /\/pdfjs\/([a-z_]+)\/([A-Za-z0-9._-]+)$/.exec((req.url ?? '').split('?')[0]!)
        const file = m && PDF_ASSET_DIRS.includes(m[1]!) ? join(root, m[1]!, m[2]!) : null
        if (!file || !existsSync(file)) return next()
        res.end(readFileSync(file))
      })
    },
    generateBundle() {
      for (const dir of PDF_ASSET_DIRS) {
        for (const name of readdirSync(join(root, dir))) {
          if (/^LICENSE/.test(name) || /^quickjs/.test(name)) continue // quickjs：執行 PDF 裡的 JavaScript 用的，我們不執行
          this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: readFileSync(join(root, dir, name)) })
        }
      }
    },
  }
}

// workspace 內的 TS 套件要打包進來；原生模組 @share-doc/native 維持 external（runtime 用 require 載入 .node）。
const bundled = ['@share-doc/host-electron', '@share-doc/host-api', '@share-doc/sync-client', '@share-doc/github-bridge']

export default defineConfig({
  main: { build: { externalizeDeps: { exclude: bundled } } },
  preload: { build: { externalizeDeps: { exclude: bundled } } },
  renderer: { plugins: [react(), tailwindcss(), csp, sandboxShellPlugin(), pdfAssets()], define: { __SD_VERSION__: JSON.stringify(version) } },
})
