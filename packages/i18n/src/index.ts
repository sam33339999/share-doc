import i18next from 'i18next'
import { initReactI18next, useTranslation } from 'react-i18next'
import en from './locales/en.json'
import zhTW from './locales/zh-TW.json'

export const LANGUAGES = ['zh-TW', 'en'] as const
export type Language = (typeof LANGUAGES)[number]

export const resources = { 'zh-TW': { translation: zhTW }, en: { translation: en } } as const

let initialized = false

/** 初始化翻譯；預設繁體中文。可以重複呼叫。 */
export function initI18n(lng: Language = 'zh-TW') {
  if (!initialized) {
    initialized = true
    void i18next.use(initReactI18next).init({
      resources,
      lng,
      fallbackLng: 'zh-TW',
      interpolation: { escapeValue: false }, // React 會自己跳脫
      initAsync: false,
    })
  } else if (i18next.language !== lng) {
    void i18next.changeLanguage(lng)
  }
  return i18next
}

export const t = (key: string, opts?: Record<string, unknown>): string => (opts ? i18next.t(key, opts) : i18next.t(key))
export const useT = () => useTranslation().t
export { i18next }
