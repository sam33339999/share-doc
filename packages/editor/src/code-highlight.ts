// 程式碼上色：Shiki（和 VS Code 同一套 TextMate 文法），預覽和編輯器共用，顏色一致。
// - 用 JavaScript regex 引擎：不需要 wasm，也不需要 eval（Web 版的 CSP 不允許）
// - 文法按需載入：第一次遇到某個語言時回傳 null（先顯示純文字），載完通知訂閱者重畫
// - 一次產生亮色和暗色兩組顏色（CSS 變數 --shiki-light / --shiki-dark），切換主題不用重新上色
import { bundledLanguages } from 'shiki/langs'
import type { HighlighterCore, ThemedToken } from 'shiki/core'

const THEMES = { light: 'github-light', dark: 'github-dark' } as const

let highlighter: HighlighterCore | null = null
let starting: Promise<HighlighterCore> | null = null
const loading = new Map<string, Promise<void>>()
const failed = new Set<string>()
const listeners = new Set<() => void>()
let version = 0

function start(): Promise<HighlighterCore> {
  starting ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, light, dark] = await Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript'),
      import('shiki/themes/github-light.mjs'),
      import('shiki/themes/github-dark.mjs'),
    ])
    highlighter = await createHighlighterCore({
      themes: [light.default, dark.default],
      langs: [],
      engine: createJavaScriptRegexEngine(),
    })
    return highlighter
  })()
  return starting
}

function notify() {
  version++
  for (const l of listeners) l()
}

/** ```後面的語言標記 → Shiki 認得的語言（含別名，例如 js、ts、sh、py）；不認得就是 null。 */
export function codeLanguage(info: string): string | null {
  const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  return lang && Object.hasOwn(bundledLanguages, lang) ? lang : null
}

function load(lang: string) {
  if (loading.has(lang) || failed.has(lang)) return
  loading.set(
    lang,
    (async () => {
      try {
        const hl = await start()
        await hl.loadLanguage(bundledLanguages[lang as keyof typeof bundledLanguages])
        notify()
      } catch (e) {
        failed.add(lang)
        console.warn(`[code-highlight] 無法載入語言 ${lang}`, e)
      }
    })(),
  )
}

/**
 * 同步取得上色後的 token（每行一個陣列）。文法還沒載入時回傳 null 並開始載入，
 * 載完會呼叫 onHighlighterUpdate 的訂閱者。
 */
export function highlightTokens(code: string, info: string): ThemedToken[][] | null {
  const lang = codeLanguage(info)
  if (!lang) return null
  if (!highlighter || !highlighter.getLoadedLanguages().includes(highlighter.resolveLangAlias(lang))) {
    load(lang)
    return null
  }
  try {
    return highlighter.codeToTokens(code, { lang, themes: THEMES, defaultColor: false }).tokens
  } catch {
    return null
  }
}

/** token 的 style 屬性（只有 CSS 變數，實際顏色由 `.sd-tok` 的 CSS 依主題決定）。 */
export function tokenStyle(t: ThemedToken): string {
  return t.htmlStyle ? Object.entries(t.htmlStyle).map(([k, v]) => `${k}:${v}`).join(';') : ''
}

/** 有新語言載入完成時通知（要重畫）。回傳取消訂閱。 */
export function onHighlighterUpdate(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** 每載入一個語言就加一；可以拿來判斷畫面是否需要重畫。 */
export const highlighterVersion = () => version

/** 等所有正在載入的語言完成（測試用）。 */
export async function whenHighlighterIdle() {
  await Promise.all(loading.values())
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** 預覽用：上色後的 HTML（放進 `<pre><code>` 裡）；還不能上色時回傳空字串（markdown-it 會自己跳脫原文）。 */
export function highlightHtml(code: string, info: string): string {
  const lines = highlightTokens(code.replace(/\n$/, ''), info)
  if (!lines) return ''
  return (
    lines
      .map((line) =>
        line
          .map((t) => {
            const style = tokenStyle(t)
            return style ? `<span class="sd-tok" style="${style}">${escapeHtml(t.content)}</span>` : escapeHtml(t.content)
          })
          .join(''),
      )
      .join('\n') + '\n'
  )
}
