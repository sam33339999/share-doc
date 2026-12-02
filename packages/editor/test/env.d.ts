// 測試裡用 Vite 的 `?raw` 讀檔案原文（測試在瀏覽器裡跑，沒有 node:fs）
declare module '*?raw' {
  const text: string
  export default text
}
