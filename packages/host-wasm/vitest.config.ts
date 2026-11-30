import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

// 用真的瀏覽器跑：真的 IndexedDB、真的 wasm。
export default defineConfig({
  test: {
    browser: { enabled: true, provider: playwright(), headless: true, instances: [{ browser: 'chromium' }] },
  },
})
