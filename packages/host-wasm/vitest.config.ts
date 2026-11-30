import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

// 用真的瀏覽器跑：真的 IndexedDB、真的 wasm。
export default defineConfig({
  test: {
    // 啟動真的 sd-relay，給同步的契約測試用
    globalSetup: ['../sync-client/testing/global-setup.ts', '../github-bridge/testing/global-setup.ts'],
    browser: { enabled: true, provider: playwright(), headless: true, instances: [{ browser: 'chromium' }] },
  },
})
