#!/usr/bin/env node
// 從 SVG 產生各平台的圖示：`pnpm icons`
//
//   apps/desktop/build/icon.svg   完整版（原始檔，手寫）
//   apps/web/public/favicon.svg   小尺寸簡化版（原始檔，手寫）
//
// 產生：
//   apps/desktop/build/icon.png       1024，滿版；electron-builder 用它做 Windows .ico、Linux 各尺寸，執行時也當視窗圖示
//   apps/desktop/build/icon-mac.png   1024，四周留白（macOS 的圖示格線：824 的圓角方塊）；electron-builder 用它做 .icns
//   apps/web/public/favicon-32.png    不支援 SVG favicon 的瀏覽器
//   apps/web/public/apple-touch-icon.png  180，iOS 加到主畫面（不透明，圓角由系統裁）
//   apps/web/public/icon-192.png、icon-512.png   安裝成 App（PWA）時的圖示，見 manifest.webmanifest
//   apps/web/public/icon-maskable-512.png        Android 會自己裁形狀的版本：鋪滿底色，圖示本體縮在中間的安全範圍
//
// 用 Playwright 的 Chromium 算圖（桌面版 E2E 本來就裝了），不多加相依套件。
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const { chromium } = createRequire(join(root, 'apps/desktop/package.json'))('@playwright/test')

const full = readFileSync(join(root, 'apps/desktop/build/icon.svg'), 'utf8')
const small = readFileSync(join(root, 'apps/web/public/favicon.svg'), 'utf8')

/** [輸出路徑, SVG, 邊長, 圖示本體佔的比例, 背景] */
const outputs = [
  ['apps/desktop/build/icon.png', full, 1024, 1, 'transparent'],
  ['apps/desktop/build/icon-mac.png', full, 1024, 824 / 1024, 'transparent'],
  ['apps/web/public/favicon-32.png', small, 32, 1, 'transparent'],
  // iOS 會自己裁圓角，透明的角會變黑；鋪滿底色，圖示本體放大到圓角剛好出界
  ['apps/web/public/apple-touch-icon.png', small, 180, 1, '#1c1c20'],
  ['apps/web/public/icon-192.png', full, 192, 1, 'transparent'],
  ['apps/web/public/icon-512.png', full, 512, 1, 'transparent'],
  ['apps/web/public/icon-maskable-512.png', small, 512, 0.72, '#1c1c20'],
]

const browser = await chromium.launch()
try {
  for (const [path, svg, size, scale, background] of outputs) {
    const page = await browser.newPage({ viewport: { width: size, height: size } })
    const inner = Math.round(size * scale)
    await page.setContent(
      `<body style="margin:0;width:${size}px;height:${size}px;display:grid;place-items:center;background:${background}">` +
        `<div style="width:${inner}px;height:${inner}px;display:grid">${svg}</div></body>`,
    )
    writeFileSync(join(root, path), await page.screenshot({ omitBackground: true }))
    await page.close()
    console.log(`${path}  ${size}×${size}`)
  }
} finally {
  await browser.close()
}
