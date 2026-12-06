// 預覽裡每個程式碼區塊、Mermaid 圖表右上角的按鈕（AI 的回答用：一則回答有好幾版圖表時，只拿其中一個）。
// 預覽的區塊由 createPreviewMount 管理（內容變了整塊換掉），所以按鈕是事後加進區塊裡的，換掉的區塊再補一次。

/** 預覽裡的一個程式碼區塊。 */
export interface CodeBlock {
  /** 語言（```後面那個字；沒有寫是空字串）。Mermaid 圖表是 `mermaid`。 */
  lang: string
  /** 裡面的內容（不含 ``` 那兩行、結尾沒有換行）。 */
  code: string
  /** 可以直接貼回 Markdown 的寫法（含 ``` 那兩行）。 */
  fenced: string
}

export interface CodeAction {
  id: string
  label: string
  /** 回傳字串（或 resolve 成字串）就暫時把按鈕換成那段字（例如「已複製」）。 */
  run: (block: CodeBlock, button: HTMLButtonElement) => void | string | Promise<void | string>
}

/** 包成 ``` 區塊；內容裡有 ``` 就用更長的圍欄。 */
export function fenceCode(code: string, lang = ''): string {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map((m) => m[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}${lang}\n${code}\n${fence}`
}

const BLOCKS = '.sd-mermaid[data-source], pre'
const FEEDBACK_MS = 1500

/** 這個元素是哪個程式碼區塊（不是就回傳 null）。 */
export function codeBlockOf(el: HTMLElement): CodeBlock | null {
  if (el.classList.contains('sd-mermaid')) {
    const code = el.dataset.source
    return code === undefined ? null : { lang: 'mermaid', code, fenced: fenceCode(code, 'mermaid') }
  }
  // Mermaid 語法錯誤時的訊息也是 <pre>，不算
  if (el.tagName !== 'PRE' || el.closest('.sd-mermaid')) return null
  const inner = el.querySelector(':scope > code')
  if (!inner) return null
  const lang = [...inner.classList].find((c) => c.startsWith('language-'))?.slice('language-'.length) ?? ''
  const code = (inner.textContent ?? '').replace(/\n$/, '')
  return { lang, code, fenced: fenceCode(code, lang) }
}

/**
 * 在 `root` 裡每個程式碼區塊、Mermaid 圖表加上一排按鈕；之後新出現的區塊（串流、圖表引擎載完重畫）也會補上。回傳清除函式。
 */
export function attachCodeActions(root: HTMLElement, actions: CodeAction[]): () => void {
  const decorate = () => {
    for (const el of root.querySelectorAll<HTMLElement>(BLOCKS)) {
      if (el.querySelector(':scope > .sd-code-actions') || !codeBlockOf(el)) continue
      const bar = document.createElement('div')
      bar.className = 'sd-code-actions'
      for (const a of actions) {
        const b = document.createElement('button')
        b.type = 'button'
        b.textContent = a.label
        b.dataset.testid = `code-action-${a.id}`
        b.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          // 按的當下才讀：內容以畫面上的為準
          const block = codeBlockOf(el)
          if (!block) return
          void Promise.resolve(a.run(block, b)).then((done) => {
            if (typeof done !== 'string') return
            b.textContent = done
            setTimeout(() => (b.textContent = a.label), FEEDBACK_MS)
          })
        })
        bar.appendChild(b)
      }
      el.classList.add('sd-has-code-actions')
      el.prepend(bar)
    }
  }
  decorate()
  const observer = new MutationObserver(decorate)
  observer.observe(root, { childList: true, subtree: true })
  return () => {
    observer.disconnect()
    for (const bar of root.querySelectorAll('.sd-code-actions')) {
      bar.parentElement?.classList.remove('sd-has-code-actions')
      bar.remove()
    }
  }
}
