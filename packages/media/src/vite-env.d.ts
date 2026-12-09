// Vite 的 `?url` 匯入：拿到打包後那個檔案的網址。
declare module '*?url' {
  const url: string
  export default url
}
