// 閱讀器的「標示並截圖」：螢光筆、筆、箭頭、圓圈、方框直接畫在目前看到的頁面上，完成時把畫面（連同標示）擷取成一張圖。
//
// 標示不存在書上：畫的是蓋在閱讀區上面的一層 SVG，擷取完就丟掉。所以 EPUB（會重排）和 PDF 用同一套，書檔也完全不動。
// 擷取用 Host.capturePage（桌面版的視窗截圖）：看到什麼就擷取到什麼，EPUB 的沙盒 iframe 也擷取得到。
import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { Circle, Crop, Highlighter, MoveUpRight, NotebookPen, Pen, Sparkles, Square, Undo2, X, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'

export type AnnotateTool = 'highlight' | 'pen' | 'arrow' | 'ellipse' | 'box' | 'crop'
type Point = readonly [number, number]

/** 畫上去的一筆。`highlight`、`pen` 是整條軌跡，其他只有起點和終點。座標相對於閱讀區的左上角。 */
export interface Shape {
  tool: Exclude<AnnotateTool, 'crop'>
  color: string
  points: Point[]
}

export interface Region {
  x: number
  y: number
  width: number
  height: number
}

export const ANNOTATE_COLORS = ['#facc15', '#ef4444', '#3b82f6', '#22c55e'] as const
const TOOLS: readonly { id: AnnotateTool; icon: LucideIcon }[] = [
  { id: 'highlight', icon: Highlighter },
  { id: 'pen', icon: Pen },
  { id: 'arrow', icon: MoveUpRight },
  { id: 'ellipse', icon: Circle },
  { id: 'box', icon: Square },
  { id: 'crop', icon: Crop },
]
/** 拖不到這麼遠的當成誤觸，不留下東西。 */
const MIN_DRAG = 4

export const regionOf = (a: Point, b: Point): Region => ({ x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), width: Math.abs(a[0] - b[0]), height: Math.abs(a[1] - b[1]) })

/** 箭頭的三角形（尖端在 `to`）。 */
export function arrowHead(from: Point, to: Point, size = 14): string {
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0])
  const corner = (turn: number) => `${(to[0] - size * Math.cos(angle + turn)).toFixed(1)},${(to[1] - size * Math.sin(angle + turn)).toFixed(1)}`
  return `${to[0].toFixed(1)},${to[1].toFixed(1)} ${corner(0.45)} ${corner(-0.45)}`
}

function ShapeView({ shape }: { shape: Shape }) {
  const [a, b] = [shape.points[0]!, shape.points.at(-1)!]
  const line = { fill: 'none', stroke: shape.color, strokeLinecap: 'round', strokeLinejoin: 'round' } as const
  switch (shape.tool) {
    case 'highlight':
      return <polyline {...line} points={shape.points.map((p) => p.join(',')).join(' ')} strokeWidth={18} strokeOpacity={0.4} data-shape="highlight" />
    case 'pen':
      return <polyline {...line} points={shape.points.map((p) => p.join(',')).join(' ')} strokeWidth={3} data-shape="pen" />
    case 'arrow':
      return (
        <g data-shape="arrow">
          <line {...line} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} strokeWidth={3} />
          <polygon points={arrowHead(a, b)} fill={shape.color} />
        </g>
      )
    case 'ellipse': {
      const r = regionOf(a, b)
      return <ellipse {...line} cx={r.x + r.width / 2} cy={r.y + r.height / 2} rx={r.width / 2} ry={r.height / 2} strokeWidth={3} data-shape="ellipse" />
    }
    case 'box': {
      const r = regionOf(a, b)
      return <rect {...line} x={r.x} y={r.y} width={r.width} height={r.height} rx={4} strokeWidth={3} data-shape="box" />
    }
  }
}

/**
 * 文件裡落在這一塊（那份文件自己的視窗座標）裡的文字，照閱讀順序。上下被切到的段落只取框裡的那幾行。
 * 給截圖附文字用：圖片裡的字搜尋不到，所以把那一塊的字一起存。
 */
export function textInRect(doc: Document, rect: { left: number; top: number; right: number; bottom: number }, max = 2000): string {
  if (!doc.body) return ''
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
  const range = doc.createRange()
  let out = ''
  let lastBlock: Element | null = null
  for (let node = walker.nextNode() as Text | null; node && out.length < max; node = walker.nextNode() as Text | null) {
    const length = node.data.length
    if (!node.data.trim()) continue
    range.selectNodeContents(node)
    const b = range.getBoundingClientRect()
    if ((!b.width && !b.height) || b.bottom <= rect.top || b.top >= rect.bottom || b.right <= rect.left || b.left >= rect.right) continue
    /** 第 i 個字的垂直中心；收合掉的空白沒有位置，往後找一個有的。 */
    const middle = (i: number): number | null => {
      for (let k = i; k < Math.min(length, i + 8); k++) {
        range.setStart(node!, k)
        range.setEnd(node!, k + 1)
        const c = range.getBoundingClientRect()
        if (c.width || c.height) return (c.top + c.bottom) / 2
      }
      return null
    }
    /** 第一個「中心在 y 下面」的字（字是由上往下排的，所以可以二分）。 */
    const firstBelow = (y: number) => {
      let [lo, hi] = [0, length]
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        const m = middle(mid)
        if (m !== null && m < y) lo = mid + 1
        else hi = mid
      }
      return lo
    }
    const start = b.top < rect.top ? firstBelow(rect.top) : 0
    const end = b.bottom > rect.bottom ? firstBelow(rect.bottom) : length
    const text = node.data.slice(start, end)
    if (!text.trim()) continue
    const block = node.parentElement?.closest('p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, dt, dd, figcaption, div, section') ?? null
    out += (out && block !== lastBlock ? '\n\n' : '') + text
    lastBlock = block
  }
  return out.slice(0, max)
}

export interface Capture {
  image: Blob
  /** 擷取的範圍（視窗座標）。 */
  rect: DOMRect
}

/**
 * 蓋在閱讀區上面的標示層。`onDone` 做完（問 AI 或存進筆記）之後由外面把這一層關掉。
 * 標示期間書不能捲動（畫的東西是對著目前畫面的）。
 */
export function AnnotateLayer({ capture, onDone, onCancel, canSave }: {
  capture: (rect: { x: number; y: number; width: number; height: number }) => Promise<Uint8Array>
  onDone: (result: Capture, action: 'ask' | 'note') => Promise<void>
  onCancel: () => void
  canSave: boolean
}) {
  const t = useT()
  const root = useRef<HTMLDivElement>(null)
  const [tool, setTool] = useState<AnnotateTool>('highlight')
  const [color, setColor] = useState<string>(ANNOTATE_COLORS[0])
  const [shapes, setShapes] = useState<Shape[]>([])
  const [drawing, setDrawing] = useState<Shape | null>(null)
  const [crop, setCrop] = useState<Region | null>(null)
  const [cropping, setCropping] = useState<{ from: Point; to: Point } | null>(null)
  /** 擷取中：工具列、範圍的外框和遮罩先藏起來，不要被拍進去。 */
  const [busy, setBusy] = useState(false)

  const at = (e: ReactPointerEvent): Point => {
    const box = root.current!.getBoundingClientRect()
    return [Math.round(Math.min(box.width, Math.max(0, e.clientX - box.left))), Math.round(Math.min(box.height, Math.max(0, e.clientY - box.top)))]
  }
  const far = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) >= MIN_DRAG

  const down = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || busy) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const p = at(e)
    if (tool === 'crop') setCropping({ from: p, to: p })
    else setDrawing({ tool, color, points: [p] })
  }
  const move = (e: ReactPointerEvent) => {
    const p = at(e)
    if (cropping) setCropping({ from: cropping.from, to: p })
    else if (drawing) setDrawing({ ...drawing, points: drawing.tool === 'highlight' || drawing.tool === 'pen' ? [...drawing.points, p] : [drawing.points[0]!, p] })
  }
  const up = () => {
    if (cropping) {
      setCrop(far(cropping.from, cropping.to) ? regionOf(cropping.from, cropping.to) : null)
      setCropping(null)
    } else if (drawing) {
      if (drawing.points.length > 1 && drawing.points.some((p) => far(drawing.points[0]!, p))) setShapes((list) => [...list, drawing])
      setDrawing(null)
    }
  }

  const undo = useCallback(() => setShapes((list) => list.slice(0, -1)), [])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
      else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') undo()
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    addEventListener('keydown', onKey, true)
    return () => removeEventListener('keydown', onKey, true)
  }, [onCancel, undo])

  const finish = async (action: 'ask' | 'note') => {
    const el = root.current
    if (!el || busy) return
    setBusy(true)
    try {
      // 等工具列和範圍外框真的從畫面上消失再拍
      await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      const box = el.getBoundingClientRect()
      const area = crop ?? { x: 0, y: 0, width: box.width, height: box.height }
      const rect = new DOMRect(Math.round(box.left + area.x), Math.round(box.top + area.y), Math.round(area.width), Math.round(area.height))
      const png = await capture({ x: rect.x, y: rect.y, width: rect.width, height: rect.height })
      await onDone({ image: new Blob([png as BlobPart], { type: 'image/png' }), rect }, action)
    } finally {
      setBusy(false)
    }
  }

  const shown = cropping ? regionOf(cropping.from, cropping.to) : crop
  return (
    <div ref={root} className="absolute inset-0 z-30 touch-none" data-testid="book-annotate-layer" data-tool={tool} data-shapes={shapes.length} data-busy={busy || undefined}>
      <svg className={cn('size-full', tool === 'crop' ? 'cursor-crosshair' : 'cursor-cell')} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} data-testid="book-annotate-canvas">
        {[...shapes, ...(drawing ? [drawing] : [])].map((s, i) => (
          <ShapeView key={i} shape={s} />
        ))}
        {shown && !busy && (
          <g data-testid="book-annotate-crop" pointerEvents="none">
            {/* 範圍外面蓋一層暗的；外框畫在範圍外面一點，擷取時反正藏起來 */}
            <path d={`M0 0H100000V100000H0Z M${shown.x} ${shown.y}h${shown.width}v${shown.height}h${-shown.width}Z`} fillRule="evenodd" fill="rgb(0 0 0 / 0.35)" />
            <rect x={shown.x - 1} y={shown.y - 1} width={shown.width + 2} height={shown.height + 2} fill="none" stroke="#fff" strokeWidth={1.5} strokeDasharray="6 4" />
          </g>
        )}
      </svg>
      {!busy && (
        <div className="absolute top-2 left-1/2 flex max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg" data-testid="book-annotate-bar">
          {TOOLS.map(({ id, icon: Icon }) => (
            <Button key={id} variant={tool === id ? 'secondary' : 'ghost'} size="icon-sm" onClick={() => setTool(id)} aria-pressed={tool === id} aria-label={t(`books.tools.${id}`)} title={t(`books.tools.${id}`)} data-testid={`book-tool-${id}`}>
              <Icon />
            </Button>
          ))}
          <span className="mx-0.5 h-5 w-px bg-border" />
          {ANNOTATE_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              className={cn('size-5 rounded-full border', color === c && 'ring-2 ring-foreground ring-offset-1 ring-offset-popover')}
              style={{ background: c }}
              onClick={() => setColor(c)}
              aria-label={t('books.tools.color')}
              aria-pressed={color === c}
              data-testid="book-tool-color"
            />
          ))}
          <Button variant="ghost" size="icon-sm" onClick={undo} disabled={shapes.length === 0} aria-label={t('books.tools.undo')} title={t('books.tools.undo')} data-testid="book-annotate-undo">
            <Undo2 />
          </Button>
          <span className="mx-0.5 h-5 w-px bg-border" />
          <Button variant="ghost" size="sm" onClick={() => void finish('ask')} data-testid="book-annotate-ask">
            <Sparkles />
            {t('books.ask')}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void finish('note')} disabled={!canSave} title={canSave ? undefined : t('books.excerptReadOnly')} data-testid="book-annotate-save">
            <NotebookPen />
            {t('books.saveToNote')}
          </Button>
          <Button variant="ghost" size="icon-sm" onClick={onCancel} aria-label={t('common.cancel')} title={t('common.cancel')} data-testid="book-annotate-cancel">
            <X />
          </Button>
          <p className="w-full px-1 pb-0.5 text-center text-[11px] text-muted-foreground">{t(crop ? 'books.annotateHintCrop' : 'books.annotateHint')}</p>
        </div>
      )}
    </div>
  )
}
