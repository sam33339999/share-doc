import { describe, expect, it } from 'vitest'
import { SANDBOX_FLAGS, SANDBOX_HEIGHT, SANDBOX_READY, SANDBOX_RENDER, sandboxCsp, sandboxShell, sandboxUrl } from '../src/html-sandbox'

describe('HTML 頁面的沙盒', () => {
  it('不能跟 App 同一個來源，也不能導覽最上層的視窗', () => {
    const flags = SANDBOX_FLAGS.split(' ')
    expect(flags).toContain('allow-scripts')
    expect(flags).not.toContain('allow-same-origin')
    expect(flags.some((f) => f.startsWith('allow-top-navigation'))).toBe(false)
  })

  it('預設不能連網：只允許內嵌的 script、樣式和 data: / blob: 資源', () => {
    const csp = sandboxCsp('offline')
    expect(csp).toContain("default-src 'none'")
    expect(csp).toMatch(/connect-src blob:(;|$)/)
    expect(csp).toContain("form-action 'none'")
    expect(csp).not.toMatch(/https:/)
    expect(csp).toMatch(/script-src 'unsafe-inline'/)
  })

  it('允許連網：https 的 script、樣式、圖片、字型和連線', () => {
    const csp = sandboxCsp('network')
    for (const d of ['script-src', 'style-src', 'img-src', 'font-src', 'connect-src']) expect(csp).toMatch(new RegExp(`${d} [^;]*https:`))
    expect(csp).not.toMatch(/http:/)
  })

  it('外殼：帶自己的 CSP，送出 ready，只接受上層視窗送來的 render', () => {
    const html = sandboxShell('offline')
    expect(html).toContain(`content="${sandboxCsp('offline')}"`)
    expect(html).toContain(SANDBOX_READY)
    expect(html).toContain(`e.source !== parent`)
    expect(html).toContain(SANDBOX_RENDER)
  })

  it('外殼：要求時回報內容高度（嵌入在筆記裡、高度跟著內容）', () => {
    const html = sandboxShell('offline')
    expect(html).toContain('e.data.measure')
    expect(html).toContain(SANDBOX_HEIGHT)
    expect(html).toContain('ResizeObserver')
  })

  it('外殼的網址在 index.html 旁邊（路由在 hash 裡）', () => {
    expect(sandboxUrl('offline', 'file:///app/out/renderer/index.html#/ws/doc')).toBe('file:///app/out/renderer/sandbox.html')
    expect(sandboxUrl('network', 'https://doc.example.com/#/ws/doc')).toBe('https://doc.example.com/sandbox-net.html')
  })
})
