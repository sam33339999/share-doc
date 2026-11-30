import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'

// 正式版才加 CSP（開發模式的 HMR 需要 inline script）。
const csp: Plugin = {
  name: 'sd-csp',
  apply: 'build',
  transformIndexHtml(html: string) {
    const policy = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'", // CodeMirror 會動態插入樣式
      "img-src 'self' blob: data:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-src 'none'",
    ].join('; ')
    return html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`)
  },
}

// workspace 內的 TS 套件要打包進來；原生模組 @share-doc/native 維持 external（runtime 用 require 載入 .node）。
const bundled = ['@share-doc/host-electron', '@share-doc/host-api', '@share-doc/sync-client', '@share-doc/github-bridge']

export default defineConfig({
  main: { build: { externalizeDeps: { exclude: bundled } } },
  preload: { build: { externalizeDeps: { exclude: bundled } } },
  renderer: { plugins: [react(), tailwindcss(), csp] },
})
