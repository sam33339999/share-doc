import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { readFileSync } from 'node:fs'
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

export default defineConfig({
  plugins: [react(), tailwindcss(), csp, sandboxShellPlugin()],
  define: { __SD_VERSION__: JSON.stringify(version) },
  build: { target: 'es2023' },
})
