import type { ImageSize } from '@share-doc/editor'
import type { Host } from '@share-doc/host-api'
import { initI18n } from '@share-doc/i18n'
import type { GifSource } from '@share-doc/media'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { blobIdOf } from '../blob-urls'

// GIF 播放器只有筆記裡真的有 GIF 時才載入。
const GifPlayer = lazy(() => import('@share-doc/media').then((m) => ({ default: m.GifPlayer })))

type Resolve = (url: string) => Promise<{ url: string; mime: string } | null>

export type CopyGifLink = (el: HTMLElement, alt: string, pos: { timeMs: number; frame: number }) => void

function MediaEmbed({ host, url, alt, size, resolve, el, copyLink }: {
  host: Host
  url: string
  alt: string
  size: ImageSize | null
  resolve: Resolve
  el: HTMLElement
  copyLink?: CopyGifLink
}) {
  const [state, setState] = useState<{ url: string; mime: string } | null | 'missing'>(null)
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // 找不到時在背景重試：同步中別人剛貼的圖片可能還在上傳（1、2、4… 秒，最多約 1 分鐘）
    const attempt = (n: number) =>
      resolve(url).then(
        (r) => {
          if (!alive) return
          if (r) return setState(r)
          setState('missing')
          if (n < 6) timer = setTimeout(() => attempt(n + 1), 1000 * 2 ** n)
        },
        () => alive && setState('missing'),
      )
    void attempt(0)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [url, resolve])
  const id = blobIdOf(url)
  const source: GifSource | null = useMemo(
    () =>
      id
        ? {
            info: () => host.gifInfo(id),
            frame: (i) => host.gifFrame(id, i),
            thumbnails: (max, h) => host.gifThumbnails(id, max, h),
          }
        : null,
    [host, id],
  )
  // `![說明|300](…)`：寬度固定（最多跟版面一樣寬），只給寬度時高度照比例
  const style = size ? { width: size.width, height: size.height ?? undefined, objectFit: size.height ? ('contain' as const) : undefined } : undefined
  if (state === null) return null
  if (state === 'missing') return <span className="cm-sd-image-missing">🖼 {alt || url}</span>
  if (state.mime === 'image/gif' && source)
    return (
      <Suspense fallback={<img src={state.url} alt={alt} style={style} />}>
        <GifPlayer source={source} alt={alt} width={size?.width} onCopyLink={copyLink && ((pos) => copyLink(el, alt, pos))} />
      </Suspense>
    )
  return <img src={state.url} alt={alt} style={style} />
}

/** 給 live preview 的 mountMedia：在 CodeMirror widget 裡掛一個 React root。 */
export function createMediaMounter(host: Host, resolve: Resolve, copyLink?: CopyGifLink) {
  return (el: HTMLElement, url: string, alt: string, size: ImageSize | null = null) => {
    initI18n()
    const root = createRoot(el)
    root.render(<MediaEmbed host={host} url={url} alt={alt} size={size} resolve={resolve} el={el} copyLink={copyLink} />)
    // 在 CodeMirror 更新 DOM 的過程中同步 unmount 會有警告，延後一個 tick。
    return () => setTimeout(() => root.unmount(), 0)
  }
}
