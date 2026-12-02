import { describe, expect, it } from 'vitest'
import { expandZips } from '../src/import-files'

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

// 假的 unzip：內容是 JSON 的 { 路徑: 文字 }
const fakeUnzip = (data: Uint8Array) => {
  const obj = JSON.parse(dec(data)) as Record<string, string>
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, enc(v)]))
}
const zip = (obj: Record<string, string>) => enc(JSON.stringify(obj))

describe('expandZips', () => {
  it('Notion 的 Part zip 展開在 zip 所在的資料夾，其他檔案不動', () => {
    const files = [
      { path: 'Export-1-Part-1.zip', data: zip({ 'A 1.md': '# A', 'dir/': '' }) },
      { path: 'sub/Part-2.ZIP', data: zip({ 'B 2.md': '# B', '__MACOSX/x': '' }) },
      { path: 'note.md', data: enc('n') },
    ]
    const out = expandZips(files, fakeUnzip)
    expect(out.map((f) => f.path).sort()).toEqual(['A 1.md', 'note.md', 'sub/B 2.md'])
  })

  it('解不開的 zip 照原樣留著；最多展開兩層', () => {
    const bad = { path: 'bad.zip', data: enc('not json') }
    expect(expandZips([bad], fakeUnzip)).toEqual([bad])
    const deep = zip({ 'l2.zip': JSON.stringify({ 'l3.zip': JSON.stringify({ 'x.md': 'x' }) }) })
    expect(expandZips([{ path: 'l1.zip', data: deep }], fakeUnzip).map((f) => f.path)).toEqual(['l3.zip'])
  })
})
