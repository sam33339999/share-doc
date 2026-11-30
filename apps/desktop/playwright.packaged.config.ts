import { defineConfig } from '@playwright/test'

// 對「打包後」的執行檔做冒煙測試（先執行 pnpm package:dir）。
export default defineConfig({
  testDir: './e2e-packaged',
  timeout: 90_000,
  workers: 1,
  reporter: [['list']],
})
