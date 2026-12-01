import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'

const version = (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version

// 打包成一個 Node 執行檔（dist/main.js）：所有 JS（包括 workspace 的 TS 套件和 npm 套件）都打包進來，
// 只有原生模組 @share-doc/native 維持 external（runtime 載入 .node），這樣放到哪裡都能直接用 node 執行。
export default defineConfig({
  define: { __SD_VERSION__: JSON.stringify(version) },
  ssr: { noExternal: true, external: ['@share-doc/native'] },
  build: {
    ssr: 'src/main.ts',
    target: 'node24',
    outDir: 'dist',
    emptyOutDir: true,
    minify: false,
    rolldownOptions: {
      output: { entryFileNames: 'main.js', format: 'es', banner: '#!/usr/bin/env node' },
    },
  },
})
