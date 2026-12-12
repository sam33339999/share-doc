import '@share-doc/ui-kit/globals.css'
import { App, initTheme } from '@share-doc/app-shell'
import { createWasmHost } from '@share-doc/host-wasm'
import { initI18n } from '@share-doc/i18n'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { StorageNotice } from './StorageNotice'

initI18n()
initTheme()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App host={createWasmHost()} extensions={{ sidebarFooter: <StorageNotice /> }} />
  </StrictMode>,
)

// 裝到主畫面後離線也打得開：只在正式建置註冊（開發時每次存檔都換檔案，快取只會礙事）
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('[share-doc] service worker 註冊失敗', e))
  })
}
