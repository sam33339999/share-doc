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
