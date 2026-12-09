// 測試用的 PDF（單元測試和桌面版 E2E 共用）：每頁一行字、兩項目錄（第一頁和最後一頁）、書名和作者。手寫的，不靠任何函式庫。
export interface PdfFixtureOptions {
  pages?: number
  title?: string
  /** 不要目錄。 */
  noOutline?: boolean
  /** 這幾頁（從 1 算）沒有文字，只畫一個色塊：掃描版、整頁是圖的樣子。 */
  noTextPages?: number[]
}

export function pdfBytes(opts: PdfFixtureOptions = {}): Uint8Array {
  const pages = opts.pages ?? 3
  const title = opts.title ?? 'Test PDF'
  const pageId = (i: number) => 3 + i * 2
  const fontId = 3 + pages * 2
  const outlineId = fontId + 1
  const infoId = outlineId + 3
  const objects = new Map<number, string>()
  objects.set(1, `<< /Type /Catalog /Pages 2 0 R${opts.noOutline ? '' : ` /Outlines ${outlineId} 0 R`} >>`)
  objects.set(2, `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_v, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${pages} >>`)
  for (let i = 0; i < pages; i++) {
    const stream = opts.noTextPages?.includes(i + 1) ? '0.13 0.77 0.37 rg 40 200 220 160 re f' : `BT /F1 18 Tf 40 340 Td (Page ${i + 1} text of the test book) Tj ET`
    objects.set(pageId(i), `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents ${pageId(i) + 1} 0 R /Resources << /Font << /F1 ${fontId} 0 R >> >> >>`)
    objects.set(pageId(i) + 1, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  }
  objects.set(fontId, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  objects.set(outlineId, `<< /Type /Outlines /First ${outlineId + 1} 0 R /Last ${outlineId + 2} 0 R /Count 2 >>`)
  objects.set(outlineId + 1, `<< /Title (Chapter One) /Parent ${outlineId} 0 R /Next ${outlineId + 2} 0 R /Dest [${pageId(0)} 0 R /Fit] >>`)
  objects.set(outlineId + 2, `<< /Title (Last Chapter) /Parent ${outlineId} 0 R /Prev ${outlineId + 1} 0 R /Dest [${pageId(pages - 1)} 0 R /Fit] >>`)
  objects.set(infoId, `<< /Title (${title}) /Author (Jane Doe) >>`)

  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let id = 1; id <= infoId; id++) {
    offsets[id] = out.length
    out += `${id} 0 obj\n${objects.get(id)}\nendobj\n`
  }
  const xref = out.length
  out += `xref\n0 ${infoId + 1}\n0000000000 65535 f \n`
  for (let id = 1; id <= infoId; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`
  out += `trailer\n<< /Size ${infoId + 1} /Root 1 0 R /Info ${infoId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Uint8Array.from(out, (c) => c.charCodeAt(0))
}
