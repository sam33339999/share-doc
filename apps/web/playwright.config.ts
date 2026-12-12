import { defineConfig, devices } from '@playwright/test'

// 手機版面的測試（mobile.spec.ts）只在手機的 project 跑；其他測試假設桌面版面（側欄在旁邊），只在桌面的 project 跑。
const MOBILE = /mobile\.spec\.ts/

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  fullyParallel: true,
  reporter: [['list']],
  // service worker 預設擋掉：它會快取檔案，測試之間互相影響；要測它的（pwa.spec.ts）自己打開
  use: { baseURL: 'http://localhost:4173', trace: 'retain-on-failure', serviceWorkers: 'block' },
  webServer: { command: 'pnpm preview', url: 'http://localhost:4173', reuseExistingServer: !process.env.CI },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] }, testIgnore: MOBILE },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] }, testIgnore: MOBILE },
    { name: 'webkit', use: { ...devices['Desktop Safari'] }, testIgnore: MOBILE },
    // 手機：Android 的 Chrome，和 iPhone 的 Safari（WebKit；之後 iOS App 的 WebView 也是它）
    { name: 'mobile-chrome', use: { ...devices['Pixel 7'] }, testMatch: MOBILE },
    { name: 'mobile-safari', use: { ...devices['iPhone 14'] }, testMatch: MOBILE },
  ],
})
