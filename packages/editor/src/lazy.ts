// 延遲載入的資源（Shiki 的語言文法、pele 圖表引擎）載完時通知畫面重畫。
// 渲染時資源還沒到就先畫佔位（純文字、空白框），載完後透過這裡觸發重畫。
import { StateEffect } from '@codemirror/state'
import { ViewPlugin, type EditorView } from '@codemirror/view'

const listeners = new Set<() => void>()
let version = 0

/** 有資源載入完成時呼叫。 */
export function notifyLazyLoaded() {
  version++
  for (const l of listeners) l()
}

/** 訂閱「有資源載入完成」。回傳取消訂閱。 */
export function onLazyLoaded(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** 每載完一個資源就加一；widget 用它判斷要不要重畫。 */
export const lazyVersion = () => version

/** 資源載完後送進編輯器的 effect，讓 StateField 類的裝飾重算。 */
export const lazyRefresh = StateEffect.define<null>()

/** 訂閱載入完成並送出 lazyRefresh。同一個實例，多處引用時 CodeMirror 只會裝一次。 */
export const lazyRefreshPlugin = ViewPlugin.fromClass(
  class {
    alive = true
    unsubscribe: () => void
    constructor(view: EditorView) {
      // 用 setTimeout 避開「在 update 裡 dispatch」
      this.unsubscribe = onLazyLoaded(() => setTimeout(() => this.alive && view.dispatch({ effects: lazyRefresh.of(null) })))
    }
    destroy() {
      this.alive = false
      this.unsubscribe()
    }
  },
)
