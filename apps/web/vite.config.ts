import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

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
      "connect-src 'self' ws: wss: https://api.github.com", // 同步：連到使用者設定的 Relay；GitHub 匯出、匯入
      "object-src 'none'",
      "base-uri 'none'",
      "frame-src 'none'",
    ].join('; ')
    return html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`)
  },
}

export default defineConfig({
  plugins: [react(), tailwindcss(), csp],
  build: { target: 'es2023' },
})
