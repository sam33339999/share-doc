// 搜尋結果裡要標出來的字（純函式，「尋找」視窗用）。

/**
 * 文字裡要標出來的區段（[開始, 結束)）。`terms` 是搜尋引擎回傳的命中字（已經是小寫），比對不分大小寫。
 * 重疊、相連的合併成一段：中文是兩個字一組比對的，「向量」「量資」「資料」「料庫」都命中時標成一整段「向量資料庫」。
 */
export function markRanges(text: string, terms: readonly string[]): [number, number][] {
  const lower = text.toLowerCase()
  if (lower.length !== text.length) return [] // 極少數字元轉小寫後長度會變，位置對不上就不標
  const found: [number, number][] = []
  for (const term of terms) {
    if (!term) continue
    for (let i = lower.indexOf(term); i !== -1; i = lower.indexOf(term, i + 1)) found.push([i, i + term.length])
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out: [number, number][] = []
  for (const r of found) {
    const last = out[out.length - 1]
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
    else out.push([r[0], r[1]])
  }
  return out
}
