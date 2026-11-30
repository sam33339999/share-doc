import '@share-doc/ui-kit/globals.css'
import { App, initTheme } from '@share-doc/app-shell'
import { createElectronHost } from '@share-doc/host-electron/renderer'
import { initI18n } from '@share-doc/i18n'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

initI18n()
initTheme()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App host={createElectronHost()} />
  </StrictMode>,
)
