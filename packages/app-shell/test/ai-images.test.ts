// AI 對話的圖片（docs/ai-chat-spec.md）：縮小的尺寸、貼上時收不收、轉 base64。
import { describe, expect, it } from 'vitest'
import { blobToBase64, filesFromPaste, fitWithin } from '../src/ai/images'

const clip = (files: File[], data: Record<string, string>) =>
  ({ files: files as unknown as FileList, types: [...Object.keys(data), ...(files.length ? ['Files'] : [])], getData: (t: string) => data[t] ?? '' }) as Pick<DataTransfer, 'files' | 'types' | 'getData'>
const png = new File(['x'], 'image.png', { type: 'image/png' })

describe('fitWithin', () => {
  it('長邊不超過上限就不動；超過等比例縮小', () => {
    expect(fitWithin(800, 600, 2000)).toEqual({ width: 800, height: 600 })
    expect(fitWithin(4000, 2000, 2000)).toEqual({ width: 2000, height: 1000 })
    expect(fitWithin(1000, 3000, 2000)).toEqual({ width: 667, height: 2000 })
    expect(fitWithin(10000, 1, 2000)).toEqual({ width: 2000, height: 1 })
  })
})

describe('filesFromPaste', () => {
  it('沒有檔案：照一般的方式貼', () => {
    expect(filesFromPaste(clip([], { 'text/plain': 'hi' }))).toBeNull()
    expect(filesFromPaste(null)).toBeNull()
  })
  it('螢幕截圖、對圖片按「複製圖片」（只有 HTML，沒有純文字）：收圖片', () => {
    expect(filesFromPaste(clip([png], {}))).toEqual([png])
    expect(filesFromPaste(clip([png], { 'text/html': '<img src="https://example.com/a.png">' }))).toEqual([png])
  })
  it('從 Excel、Word 複製（有格式的文字加一張截圖）：當文字貼', () => {
    expect(filesFromPaste(clip([png], { 'text/plain': 'a\tb', 'text/html': '<table></table>' }))).toBeNull()
    expect(filesFromPaste(clip([png], { 'text/plain': 'a', 'text/rtf': '{\\rtf1}' }))).toBeNull()
  })
  it('在檔案管理員複製檔案（純文字是檔名）：收檔案', () => {
    expect(filesFromPaste(clip([png], { 'text/plain': 'image.png' }))).toEqual([png])
  })
})

describe('blobToBase64', () => {
  it('跟 btoa 一樣；大的檔案分段轉', async () => {
    expect(await blobToBase64(new Blob(['abc']))).toBe('YWJj')
    const big = new Uint8Array(100_000).map((_, i) => i % 251)
    const b64 = await blobToBase64(new Blob([big]))
    expect(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))).toEqual(big)
  })
})
