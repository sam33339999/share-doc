import type { Page } from '@playwright/test'

/**
 * 用 Chromium 的 CDP 模擬輸入法組字。
 *
 * 事件順序和真的輸入法一樣：compositionstart → compositionupdate / input（isComposing=true）→
 * compositionend。組字中按 Enter 送出的 keydown 是 keyCode 229、isComposing=true，
 * 跟注音、倉頡、拼音在 Chrome 上的行為相同。
 * 只有 Chromium 系（Electron、Chrome）有 CDP；畫面上選字框的位置還是要手動看。
 */
export async function ime(page: Page) {
  const cdp = await page.context().newCDPSession(page)
  const api = {
    /** 依序顯示組字中的文字（例如 'ㄅ'、'ㄅㄧˇ'），游標停在組字文字的最後。 */
    async compose(...steps: string[]) {
      for (const text of steps) {
        await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
      }
    },
    /** 選字確認，組字結束。 */
    async commit(text: string) {
      await cdp.send('Input.insertText', { text })
    },
    /** 組字中按 Enter：輸入法吃掉這個鍵，網頁只看到 keyCode 229。 */
    async enter() {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 229 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    },
    /** 組字 → 按 Enter 選字 → 確認，模擬最常見的打字方式。 */
    async type(steps: string[], result: string) {
      await api.compose(...steps)
      await api.enter()
      await api.commit(result)
    },
  }
  return api
}
