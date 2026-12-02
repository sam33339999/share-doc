import type { ExportedFile } from './host'

/**
 * 匯入的檔案裡有 .zip 時展開，放在 zip 所在的資料夾（Notion 的大型匯出會把 `…-Part-1.zip`、`…-Part-2.zip`
 * 包在外層的 zip 裡，每個 Part 是同一棵目錄的一部分）。`unzip` 由 Host 提供（fflate 的 unzipSync）。
 * 最多展開兩層；解不開的 zip 照原樣留著（之後會被當成一般檔案略過）。
 */
export function expandZips(files: ExportedFile[], unzip: (data: Uint8Array) => Record<string, Uint8Array>, depth = 2): ExportedFile[] {
  const out: ExportedFile[] = []
  for (const f of files) {
    if (depth <= 0 || !/\.zip$/i.test(f.path)) {
      out.push(f)
      continue
    }
    let entries: Record<string, Uint8Array>
    try {
      entries = unzip(f.data)
    } catch {
      out.push(f)
      continue
    }
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/') + 1) : ''
    const inner = Object.entries(entries)
      .filter(([p]) => !p.endsWith('/') && !p.startsWith('__MACOSX/'))
      .map(([p, data]) => ({ path: dir + p, data }))
    out.push(...expandZips(inner, unzip, depth - 1))
  }
  return out
}

/** zip 裡如果所有檔案都在同一個最上層資料夾，把它去掉。 */
export function stripCommonRoot(files: ExportedFile[]): ExportedFile[] {
  const tops = new Set(files.map((f) => (f.path.includes('/') ? f.path.split('/')[0] : '')))
  if (tops.size !== 1 || tops.has('')) return files
  const root = [...tops][0]!.length + 1
  return files.map((f) => ({ path: f.path.slice(root), data: f.data }))
}
