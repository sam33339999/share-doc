import type { GifInfo, GifThumbsMeta } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Link, Pause, Play } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { formatTime, FrameCache, frameAt, GIF_SEEK_EVENT, seekIndex, segmentAt, SPEEDS, type GifSeek } from './timeline'

/** 播放器需要的資料來源（由 Host 提供；解碼在 Rust 端）。 */
export interface GifSource {
  info(): Promise<GifInfo>
  frame(index: number): Promise<Uint8Array>
  thumbnails(max: number, height: number): Promise<{ meta: GifThumbsMeta; data: Uint8Array }>
}

const THUMB_HEIGHT = 72
const THUMB_MAX = 48

export interface GifPlayerProps {
  source: GifSource
  alt?: string
  autoPlay?: boolean
  /** 「複製這個時間點的連結」；沒有提供就不顯示按鈕。 */
  onCopyLink?: (pos: { timeMs: number; frame: number }) => void
  /** 顯示的寬度（`![說明|300](…)`）；沒給就是 GIF 原本的大小。高度照比例。 */
  width?: number
}

/**
 * GIF 播放器：時間軸、縮圖預覽、逐格、速度、自動切出來的段落。
 * 外面可以在根元素（`[data-gif-player]`）上 dispatch {@link GIF_SEEK_EVENT} 跳到某個時間點（會暫停）。
 */
export function GifPlayer({ source, alt, autoPlay = true, onCopyLink, width }: GifPlayerProps) {
  const t = useT()
  const [info, setInfo] = useState<GifInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(autoPlay)
  /**
   * 暫停要立刻生效：播放的計時器可能在 React 重畫（清掉計時器）之前觸發，
   * 跳轉之後又多走一格（例如點 `#frame=25` 停在第 26 格）。
   */
  const playingNow = useRef(autoPlay)
  useEffect(() => {
    playingNow.current = playing
  }, [playing])
  const pause = () => {
    playingNow.current = false
    setPlaying(false)
  }
  const [speed, setSpeed] = useState(1)
  const [hover, setHover] = useState<{ x: number; time: number } | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const thumbCanvas = useRef<HTMLCanvasElement | null>(null)
  const [thumbs, setThumbs] = useState<GifThumbsMeta | null>(null)
  const cache = useRef(new FrameCache<ImageData>(60))
  /** 還在跟 Host 要的格子：同一格不重複要。 */
  const pending = useRef(new Map<number, Promise<ImageData>>())
  /** 已經畫在 canvas 上的是第幾格。 */
  const [shown, setShown] = useState(-1)
  const loops = useRef(0)
  const root = useRef<HTMLDivElement>(null)
  /** 還沒載入 info 時收到的跳轉要求。 */
  const pendingSeek = useRef<GifSeek | null>(null)

  useEffect(() => {
    let alive = true
    source.info().then(
      (i) => alive && setInfo(i),
      (e) => alive && setError(String(e)),
    )
    source.thumbnails(THUMB_MAX, THUMB_HEIGHT).then(({ meta, data }) => {
      if (!alive || !meta.frames.length) return
      const c = document.createElement('canvas')
      c.width = meta.thumbWidth * meta.frames.length
      c.height = meta.thumbHeight
      c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), c.width, c.height), 0, 0)
      thumbCanvas.current = c
      setThumbs(meta)
    }, () => {})
    return () => {
      alive = false
    }
  }, [source])

  const getFrame = useCallback(
    (i: number): Promise<ImageData> => {
      const hit = cache.current.get(i)
      if (hit) return Promise.resolve(hit)
      let p = pending.current.get(i)
      if (!p) {
        p = source
          .frame(i)
          .then((rgba) => {
            const img = new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.byteLength), info!.width, info!.height)
            cache.current.set(i, img)
            return img
          })
          .finally(() => pending.current.delete(i))
        pending.current.set(i, p)
      }
      return p
    },
    [source, info],
  )

  // 畫目前這一格；順便預先載入下一格
  useEffect(() => {
    if (!info) return
    let alive = true
    void getFrame(index).then((img) => {
      if (!alive || !canvas.current) return
      canvas.current.getContext('2d')!.putImageData(img, 0, 0)
      canvas.current.dataset.frame = String(index)
      setShown(index)
    })
    if (info.frameCount > 1) void getFrame((index + 1) % info.frameCount).catch(() => {})
    return () => {
      alive = false
    }
  }, [index, info, getFrame])

  // 播放：這一格「真的畫出來之後」停留它的時間，再換下一格。
  // 不等畫完就換的話，拿格子比播放慢時（大張 GIF、機器忙）要求會越堆越多，整個程式被拖垮；
  // 等畫完則只是播得比較慢。
  useEffect(() => {
    if (!info || !playing || info.frameCount < 2 || shown !== index) return
    const from = index
    const timer = setTimeout(() => {
      if (!playingNow.current) return
      setIndex((i) => {
        if (i !== from) return i // 計時器觸發前已經跳到別格
        const next = (i + 1) % info.frameCount
        if (next === 0) {
          loops.current++
          if (info.loopCount !== undefined && info.loopCount > 0 && loops.current >= info.loopCount) {
            setPlaying(false)
            return i
          }
        }
        return next
      })
    }, info.delays[index]! / speed)
    return () => clearTimeout(timer)
  }, [info, playing, index, shown, speed])

  // 外面要求跳轉（連結）：暫停在那個位置
  useEffect(() => {
    const el = root.current
    if (!el) return
    const onSeek = (e: Event) => {
      const s = (e as CustomEvent<GifSeek>).detail
      if (!info) {
        pendingSeek.current = s
        return
      }
      const i = seekIndex(info, s)
      if (i === null) return
      pause()
      setIndex(i)
    }
    el.addEventListener(GIF_SEEK_EVENT, onSeek)
    return () => el.removeEventListener(GIF_SEEK_EVENT, onSeek)
  })
  useEffect(() => {
    if (!info || !pendingSeek.current) return
    const i = seekIndex(info, pendingSeek.current)
    pendingSeek.current = null
    if (i === null) return
    pause()
    setIndex(i)
  }, [info])

  const track = useRef<HTMLDivElement>(null)
  const timeFromPointer = (clientX: number) => {
    const r = track.current!.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (clientX - r.left) / r.width))
    return { x: ratio * r.width, time: ratio * info!.duration }
  }
  const seek = (time: number) => setIndex(frameAt(info!.starts, Math.min(time, info!.duration - 1)))
  const step = (d: number) => {
    pause()
    setIndex((i) => (i + d + info!.frameCount) % info!.frameCount)
  }

  // 滑過時間軸時畫出縮圖
  const preview = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    if (!hover || !thumbs || !thumbCanvas.current || !preview.current || !info) return
    const fi = frameAt(info.starts, hover.time)
    let slot = 0
    for (let k = 0; k < thumbs.frames.length; k++) if (thumbs.frames[k]! <= fi) slot = k
    const ctx = preview.current.getContext('2d')!
    ctx.clearRect(0, 0, thumbs.thumbWidth, thumbs.thumbHeight)
    ctx.drawImage(thumbCanvas.current, slot * thumbs.thumbWidth, 0, thumbs.thumbWidth, thumbs.thumbHeight, 0, 0, thumbs.thumbWidth, thumbs.thumbHeight)
  }, [hover, thumbs, info])

  // 根元素一開始就要在（載入中也能收到跳轉要求）
  const shell = (children: ReactNode, className?: string) => (
    <div ref={root} className={className} data-gif-player="" data-gif-name={alt ?? ''}>
      {children}
    </div>
  )
  if (error) return shell(<span className="cm-sd-image-missing text-sm text-destructive">⚠ {alt || 'GIF'}：{error}</span>, 'inline-block')
  if (!info) return shell(<span className="text-sm text-muted-foreground">{t('app.loading')}</span>, 'inline-block')

  const segments = info.segments?.length ? info.segments : [0]
  const seg = segmentAt(segments, index)
  const toSegment = (k: number) => {
    pause()
    setIndex(segments[(k + segments.length) % segments.length]!)
  }

  const now = info.starts[index] ?? 0
  const pct = info.duration ? (now / info.duration) * 100 : 0
  const onTrackPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = timeFromPointer(e.clientX)
    setHover(p)
    if (e.buttons === 1) {
      pause()
      seek(p.time)
    }
  }

  // 顯示的寬度：拖曳調整大小時外面會設定 --sd-drag-width，即時跟著變
  const displayWidth = width ?? info.width
  const canvasWidth = `var(--sd-drag-width, ${displayWidth}px)`
  const frameWidth = `max(var(--sd-drag-width, ${displayWidth}px), ${width ? 240 : 320}px)`

  return shell(
    <div
      className="sd-gif-player my-2 inline-flex max-w-full flex-col overflow-hidden rounded-lg border bg-card select-none"
      data-testid="gif-player"
      data-segments={segments.length}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === ' ') {
          e.preventDefault()
          setPlaying((p) => !p)
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault()
          step(-1)
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          step(1)
        }
      }}
    >
      <div className="flex justify-center bg-muted/40" style={{ width: frameWidth, maxWidth: '100%' }}>
        <canvas
          ref={canvas}
          width={info.width}
          height={info.height}
          className="block max-w-full cursor-pointer bg-[conic-gradient(var(--muted)_25%,transparent_0_50%,var(--muted)_0_75%,transparent_0)] bg-[length:16px_16px]"
          style={{ aspectRatio: `${info.width} / ${info.height}`, width: canvasWidth }}
          aria-label={alt}
          role="img"
          data-testid="gif-canvas"
          onClick={() => setPlaying((p) => !p)}
        />
      </div>
      <div className="flex flex-col gap-1 px-2 pt-2 pb-1.5" style={{ width: frameWidth, maxWidth: '100%' }}>
        <div
          ref={track}
          className="relative h-4 cursor-pointer"
          data-testid="gif-scrubber"
          role="slider"
          aria-valuemin={0}
          aria-valuemax={info.frameCount - 1}
          aria-valuenow={index}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId)
            onTrackPointer(e)
          }}
          onPointerMove={onTrackPointer}
          onPointerLeave={() => setHover(null)}
        >
          <div className="absolute inset-x-0 top-1.5 h-1 rounded bg-muted" />
          <div className="absolute top-1.5 left-0 h-1 rounded bg-primary" style={{ width: `${pct}%` }} />
          {segments.slice(1).map((f) => (
            <div
              key={f}
              className="absolute top-0.5 h-3 w-0.5 -translate-x-1/2 rounded bg-foreground/50"
              style={{ left: `${((info.starts[f] ?? 0) / info.duration) * 100}%` }}
              data-testid="gif-seg-mark"
            />
          ))}
          <div className="absolute top-0.5 size-3 -translate-x-1/2 rounded-full border-2 border-primary bg-background" style={{ left: `${pct}%` }} />
          {hover && (
            <div className="pointer-events-none absolute bottom-6 z-10 -translate-x-1/2 rounded border bg-popover p-1 shadow" style={{ left: hover.x }} data-testid="gif-thumb-preview">
              {thumbs && <canvas ref={preview} width={thumbs.thumbWidth} height={thumbs.thumbHeight} className="block" />}
              <div className="text-center text-[10px] text-muted-foreground tabular-nums">{formatTime(hover.time)}</div>
            </div>
          )}
        </div>
        <div className="flex items-center gap-1 text-xs text-muted-foreground">
          <button className="rounded p-1 hover:bg-muted" onClick={() => setPlaying((p) => !p)} aria-label={playing ? t('gif.pause') : t('gif.play')} data-testid="gif-play">
            {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
          </button>
          <button className="rounded p-1 hover:bg-muted" onClick={() => step(-1)} aria-label={t('gif.prevFrame')} data-testid="gif-prev">
            <ChevronLeft className="size-4" />
          </button>
          <button className="rounded p-1 hover:bg-muted" onClick={() => step(1)} aria-label={t('gif.nextFrame')} data-testid="gif-next">
            <ChevronRight className="size-4" />
          </button>
          {segments.length > 1 && (
            <>
              <button className="rounded p-1 hover:bg-muted" onClick={() => toSegment(index === segments[seg] ? seg - 1 : seg)} aria-label={t('gif.prevSegment')} data-testid="gif-prev-seg">
                <ChevronsLeft className="size-4" />
              </button>
              <button className="rounded p-1 hover:bg-muted" onClick={() => toSegment(seg + 1)} aria-label={t('gif.nextSegment')} data-testid="gif-next-seg">
                <ChevronsRight className="size-4" />
              </button>
            </>
          )}
          <span className="tabular-nums" data-testid="gif-time">
            {formatTime(now)} / {formatTime(info.duration)}
          </span>
          <span className="ml-1 tabular-nums" data-testid="gif-frame-label">
            {t('gif.frame', { index: index + 1, total: info.frameCount })}
          </span>
          {segments.length > 1 && (
            <span className="ml-1 tabular-nums" data-testid="gif-seg-label">
              {t('gif.segment', { index: seg + 1, total: segments.length })}
            </span>
          )}
          {onCopyLink && (
            <button
              className="ml-auto rounded p-1 hover:bg-muted"
              onClick={() => onCopyLink({ timeMs: now, frame: index + 1 })}
              aria-label={t('gif.copyLink')}
              title={t('gif.copyLink')}
              data-testid="gif-copy-link"
            >
              <Link className="size-4" />
            </button>
          )}
          <select
            className={cn('rounded bg-transparent px-1 py-0.5 hover:bg-muted', !onCopyLink && 'ml-auto')}
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
            aria-label={t('gif.speed')}
            data-testid="gif-speed"
          >
            {SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  )
}
