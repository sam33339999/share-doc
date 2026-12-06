// AI 對話裡的圖片：從貼上／拖放／選檔拿到檔案、送出前縮小、轉成 base64。規格見 docs/ai-chat-spec.md。
//
// 圖片跟著對話存在這台裝置（ai/chat.ts 的 ChatStore），不進工作區、不同步。

/** 模型收的圖片格式（OpenAI 相容和 Anthropic 相容都認得的四種）。 */
export const CHAT_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
/** 長邊超過這個就縮小（再大模型那邊也會縮，只是多花傳輸和費用）。 */
export const CHAT_IMAGE_MAX_EDGE = 2000
/** 單張的上限。Anthropic 是 5 MB，base64 之後會大三分之一，所以原始大小壓在 3.5 MB 以下。 */
export const CHAT_IMAGE_MAX_BYTES = 3_500_000
/** 一則訊息最多附幾張。 */
export const CHAT_IMAGE_MAX_COUNT = 10

/** 準備好、還沒送出的圖片。 */
export interface DraftImage {
  blob: Blob
  mime: string
  width: number
  height: number
}

/** 送給模型的圖片（`data` 是 base64，不含 `data:` 開頭）。 */
export interface ChatImageData {
  mime: string
  data: string
}

/** 等比例縮到長邊不超過 `max`（本來就不超過就不動）。 */
export function fitWithin(width: number, height: number, max: number): { width: number; height: number } {
  const long = Math.max(width, height)
  if (long <= max) return { width, height }
  const k = max / long
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) }
}

/**
 * 貼上時要不要把剪貼簿裡的檔案當成附件：回傳要收的檔案，`null` 是照一般的方式貼文字。
 *
 * 從 Excel、Word 這類 App 複製時，剪貼簿裡同時有文字和一張截圖：有格式的文字（HTML／RTF）加純文字就當文字貼，
 * 不然貼表格會變成貼圖。只有純文字加檔案的情況（在檔案管理員複製檔案，文字是檔名）還是收檔案。
 */
export function filesFromPaste(data: Pick<DataTransfer, 'files' | 'types' | 'getData'> | null | undefined): File[] | null {
  const files = [...(data?.files ?? [])]
  if (!data || !files.length) return null
  const rich = data.types.includes('text/html') || data.types.includes('text/rtf')
  if (rich && data.getData('text/plain').trim()) return null
  return files
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let s = ''
  // 一次轉太長的陣列會超過引數數量的上限
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

const encode = (canvas: HTMLCanvasElement, quality: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality))

/**
 * 把一個檔案準備成可以送出的圖片：格式、尺寸、大小都在範圍內就原樣使用；
 * 不然縮到長邊 2000px 以內、轉成 JPEG（透明的地方鋪白底），還是太大就再降品質、再縮小。
 * 瀏覽器解不開的檔案（不是圖片、不支援的格式）丟出錯誤。
 */
export async function prepareImage(file: Blob): Promise<DraftImage> {
  const bitmap = await createImageBitmap(file)
  try {
    const fit = fitWithin(bitmap.width, bitmap.height, CHAT_IMAGE_MAX_EDGE)
    if (CHAT_IMAGE_TYPES.includes(file.type) && fit.width === bitmap.width && file.size <= CHAT_IMAGE_MAX_BYTES)
      return { blob: file, mime: file.type, width: bitmap.width, height: bitmap.height }
    let { width, height } = fit
    for (let attempt = 0; ; attempt++) {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('canvas 2d context unavailable')
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, width, height)
      ctx.drawImage(bitmap, 0, 0, width, height)
      for (const quality of [0.9, 0.75]) {
        const blob = await encode(canvas, quality)
        if (blob && blob.size <= CHAT_IMAGE_MAX_BYTES) return { blob, mime: 'image/jpeg', width, height }
      }
      if (attempt >= 4) throw new Error('image too large')
      ;({ width, height } = fitWithin(width, height, Math.round(Math.max(width, height) * 0.7)))
    }
  } finally {
    bitmap.close()
  }
}
