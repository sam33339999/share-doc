// App 的版本號：由 apps/desktop、apps/web 的 Vite 設定在建置時寫入（define __SD_VERSION__）。
declare const __SD_VERSION__: string | undefined

export const APP_VERSION: string = typeof __SD_VERSION__ === 'string' ? __SD_VERSION__ : 'dev'
