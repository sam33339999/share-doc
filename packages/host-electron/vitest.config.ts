import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 每個契約測試都會建立新的 SQLite 檔案。GitHub Actions 的 Windows 節點上，
    // 開一個新檔就要 0.4～0.6 秒，偶爾還會卡上好幾秒（防毒掃描新檔案），預設的 5 秒不夠。
    testTimeout: 30_000,
    // 啟動真的 sd-relay，給同步的契約測試用
    globalSetup: ['../sync-client/testing/global-setup.ts', '../github-bridge/testing/global-setup.ts'],
  },
})
