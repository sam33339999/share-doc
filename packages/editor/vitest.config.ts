import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

// CodeMirror 需要真實的版面和 selection，jsdom 測不準，所以在真的 Chromium 裡跑。
export default defineConfig({
  test: {
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: 'chromium' }],
    },
  },
})
