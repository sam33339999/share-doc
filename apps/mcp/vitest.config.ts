import { defineConfig } from 'vitest/config'

export default defineConfig({
  define: { __SD_VERSION__: JSON.stringify('test') },
  test: {
    testTimeout: 30_000,
    // 啟動真的 sd-relay
    globalSetup: ['../../packages/sync-client/testing/global-setup.ts'],
  },
})
