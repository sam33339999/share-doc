// 選取後浮出的工具列：
// - 文字格式：粗體、斜體、底線、刪除線、行內程式碼、螢光筆、文字顏色、清除格式（inline-format.ts）
// - 留言（app-shell 給了 `comment` 才有）
// - 擺放：告訴你選到了幾個區塊，並提供包成區塊、對齊、並排
// 唯讀的編輯器不顯示；編輯器沒有焦點時也不顯示（不然會一直浮在畫面上，蓋住別的面板，例如留言、通知）。
import { StateEffect, StateField, type EditorState } from '@codemirror/state'
import { EditorView, showTooltip, type Tooltip } from '@codemirror/view'
import { clearFormat, setTextColor, toggleMark, type FormatMark } from './inline-format'
import { TEXT_COLORS, type TextColorName } from './inline-html'
import { blocksInRange, rowFromRange, wrapRange } from './layout-commands'

export interface FormatToolbarLabels {
  marks: Record<FormatMark, string>
  color: string
  /** 每個顏色的名稱 */
  colors: Record<TextColorName, string>
  defaultColor: string
  clear: string
}

export interface LayoutToolbarLabels {
  /** 「已選 {count} 個區塊」 */
  selected: (count: number) => string
  block: string
  left: string
  center: string
  right: string
  /** 「並排成 {count} 欄」 */
  row: (count: number) => string
  /** 只選到一個區塊、不能並排時的提示 */
  rowNeedsTwo: string
  /** 文字格式的按鈕；沒有給就只有擺放的按鈕。 */
  format?: FormatToolbarLabels
  /** 留言按鈕：`run` 收到選取的範圍。 */
  comment?: { label: string; run: (view: EditorView, from: number, to: number) => void }
  /** 「用 AI 出成複習卡片」按鈕：`run` 收到選取的範圍。 */
  cards?: { label: string; run: (view: EditorView, from: number, to: number) => void }
}

const ICONS: Record<string, string> = {
  block: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3 2"/>',
  left: '<path d="M15 12H3M17 18H3M21 6H3"/>',
  center: '<path d="M17 12H7M19 18H5M21 6H3"/>',
  right: '<path d="M21 12H9M21 18H7M21 6H3"/>',
  row: '<rect x="3" y="4" width="7" height="16" rx="1"/><rect x="14" y="4" width="7" height="16" rx="1"/>',
  bold: '<path d="M6 12h9a4 4 0 010 8H7a1 1 0 01-1-1V5a1 1 0 011-1h7a4 4 0 010 8"/>',
  italic: '<line x1="19" x2="10" y1="4" y2="4"/><line x1="14" x2="5" y1="20" y2="20"/><line x1="15" x2="9" y1="4" y2="20"/>',
  underline: '<path d="M6 4v6a6 6 0 0 0 12 0V4"/><line x1="4" x2="20" y1="20" y2="20"/>',
  strike: '<path d="M16 4H9a3 3 0 0 0-2.83 4"/><path d="M14 12a4 4 0 0 1 0 8H6"/><line x1="4" x2="20" y1="12" y2="12"/>',
  code: '<path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/>',
  highlight: '<path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/>',
  color: '<path d="m4 20 6-16h4l6 16"/><path d="M7 14h10"/>',
  clear: '<path d="M4 7V4h16v3"/><path d="M5 20h6"/><path d="M13 4 8 20"/><path d="m15 15 5 5"/><path d="m20 15-5 5"/>',
  cards: '<rect width="18" height="14" x="3" y="5" rx="2"/><path d="M7 10h4"/><path d="M7 14h10"/>',
  comment: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="M8 12h.01"/><path d="M12 12h.01"/><path d="M16 12h.01"/>',
}

function icon(name: string) {
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`
}

/** 編輯器有沒有焦點（工具列的按鈕在 mousedown 時就 preventDefault，按它們不會失去焦點）。測試可以直接送。 */
export const setToolbarFocus = StateEffect.define<boolean>()
const focusField = StateField.define<boolean>({
  create: () => false,
  update: (v, tr) => tr.effects.reduce((acc, e) => (e.is(setToolbarFocus) ? e.value : acc), v),
})

function tooltipFor(state: EditorState, labels: LayoutToolbarLabels): Tooltip | null {
  const sel = state.selection.main
  if (sel.empty || state.readOnly || !state.field(focusField, false)) return null
  const count = blocksInRange(state, sel.from, sel.to).length
  if (!count && !labels.format && !labels.comment && !labels.cards) return null
  return {
    pos: sel.head,
    above: sel.head === sel.from,
    strictSide: false,
    arrow: false,
    create: (view) => {
      const dom = document.createElement('div')
      dom.className = 'cm-sd-layout-toolbar'
      dom.dataset.testid = 'layout-toolbar'
      const button = (name: string, title: string, run: () => boolean, disabled = false, parent: HTMLElement = dom) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.innerHTML = icon(name)
        b.title = title
        b.setAttribute('aria-label', title)
        b.dataset.testid = `toolbar-${name}`
        b.disabled = disabled
        // mousedown 時就執行，避免先失去選取
        b.addEventListener('mousedown', (e) => {
          e.preventDefault()
          if (!b.disabled) run()
          view.focus()
        })
        parent.appendChild(b)
        return b
      }
      if (labels.format) formatButtons(view, dom, labels.format, button)
      const { comment } = labels
      if (comment) {
        if (labels.format) {
          const sep = document.createElement('span')
          sep.className = 'cm-sd-toolbar-sep'
          dom.appendChild(sep)
        }
        button('comment', comment.label, () => {
          const { from, to } = view.state.selection.main
          comment.run(view, from, to)
          return true
        })
      }
      if (labels.cards) {
        const { cards } = labels
        button('cards', cards.label, () => {
          const { from, to } = view.state.selection.main
          cards.run(view, from, to)
          return true
        })
      }
      if (!count) return { dom }
      if (labels.format || comment || labels.cards) {
        const sep = document.createElement('span')
        sep.className = 'cm-sd-toolbar-sep'
        dom.appendChild(sep)
      }
      const info = document.createElement('span')
      info.className = 'cm-sd-layout-toolbar-info'
      info.textContent = labels.selected(count)
      dom.appendChild(info)
      const { from, to } = view.state.selection.main
      button('block', labels.block, () => wrapRange(view, from, to, 'block'))
      button('left', labels.left, () => wrapRange(view, from, to, 'left'))
      button('center', labels.center, () => wrapRange(view, from, to, 'center'))
      button('right', labels.right, () => wrapRange(view, from, to, 'right'))
      button('row', count >= 2 ? labels.row(count) : labels.rowNeedsTwo, () => rowFromRange(view, from, to), count < 2)
      return { dom }
    },
  }
}

type AddButton = (name: string, title: string, run: () => boolean, disabled?: boolean, parent?: HTMLElement) => HTMLButtonElement

/** 文字格式的按鈕和顏色選單。 */
function formatButtons(view: EditorView, dom: HTMLElement, labels: FormatToolbarLabels, button: AddButton) {
  const marks: FormatMark[] = ['bold', 'italic', 'underline', 'strike', 'code', 'highlight']
  for (const m of marks) button(m, labels.marks[m], () => toggleMark(view, m)).dataset.testid = `format-${m}`
  // 顏色：按一下打開色盤（放在工具列裡，選了顏色後選取範圍改變，工具列重建，色盤就關了）
  const wrap = document.createElement('span')
  wrap.className = 'cm-sd-color-picker'
  dom.appendChild(wrap)
  const palette = document.createElement('div')
  palette.className = 'cm-sd-color-palette'
  palette.dataset.testid = 'format-palette'
  palette.hidden = true
  const toggle = button('color', labels.color, () => {
    palette.hidden = !palette.hidden
    // 下面放不下（選取的文字在視窗底部）就往上開，不然色盤在視窗外面點不到
    palette.classList.remove('cm-sd-color-palette-up')
    if (!palette.hidden) {
      const r = palette.getBoundingClientRect()
      if (r.bottom > window.innerHeight && wrap.getBoundingClientRect().top - r.height - 8 >= 0) palette.classList.add('cm-sd-color-palette-up')
    }
    toggle.setAttribute('aria-expanded', String(!palette.hidden))
    return true
  }, false, wrap)
  toggle.dataset.testid = 'format-color'
  toggle.setAttribute('aria-haspopup', 'true')
  toggle.setAttribute('aria-expanded', 'false')
  wrap.appendChild(palette)
  const swatch = (testid: string, title: string, color: string | null) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'cm-sd-swatch'
    b.title = title
    b.setAttribute('aria-label', title)
    b.dataset.testid = testid
    b.innerHTML = '<span>A</span>'
    if (color) b.style.color = color
    b.addEventListener('mousedown', (e) => {
      e.preventDefault()
      setTextColor(view, color)
      view.focus()
    })
    palette.appendChild(b)
  }
  swatch('format-color-default', labels.defaultColor, null)
  for (const c of TEXT_COLORS) swatch(`format-color-${c.name}`, labels.colors[c.name], c.light)
  button('clear', labels.clear, () => clearFormat(view)).dataset.testid = 'format-clear'
}

export function layoutToolbar(labels: LayoutToolbarLabels) {
  return [
    focusField,
    EditorView.focusChangeEffect.of((_state, focusing) => setToolbarFocus.of(focusing)),
    StateField.define<Tooltip | null>({
      create: (state) => tooltipFor(state, labels),
      update: (value, tr) =>
        tr.docChanged || tr.selection || tr.effects.some((e) => e.is(setToolbarFocus)) ? tooltipFor(tr.state, labels) : value,
      provide: (f) => showTooltip.from(f),
    }),
    EditorView.theme({
      '.cm-tooltip.cm-sd-layout-toolbar, .cm-sd-layout-toolbar': {
        display: 'flex',
        alignItems: 'center',
        gap: '2px',
        padding: '3px',
        backgroundColor: 'var(--popover)',
        color: 'var(--popover-foreground)',
        border: '1px solid var(--border)',
        borderRadius: '8px',
        boxShadow: '0 4px 12px rgb(0 0 0 / 0.12)',
        fontFamily: 'var(--font-sans)',
      },
      '.cm-tooltip:has(> .cm-sd-layout-toolbar)': { border: 'none', background: 'transparent' },
      '.cm-sd-layout-toolbar-info': { fontSize: '12px', color: 'var(--muted-foreground)', padding: '0 6px' },
      '.cm-sd-toolbar-sep': { width: '1px', height: '18px', margin: '0 4px', backgroundColor: 'var(--border)' },
      '.cm-sd-color-picker': { position: 'relative', display: 'flex' },
      '.cm-sd-color-palette': {
        position: 'absolute',
        top: '34px',
        left: '-6px',
        zIndex: '10',
        display: 'grid',
        gridTemplateColumns: 'repeat(5, 28px)',
        gap: '2px',
        padding: '4px',
        backgroundColor: 'var(--popover)',
        border: '1px solid var(--border)',
        borderRadius: '8px',
        boxShadow: '0 4px 12px rgb(0 0 0 / 0.12)',
      },
      '.cm-sd-color-palette[hidden]': { display: 'none' },
      '.cm-sd-color-palette.cm-sd-color-palette-up': { top: 'auto', bottom: '34px' },
      '.cm-sd-layout-toolbar .cm-sd-swatch': { fontWeight: '650', fontSize: '15px', fontFamily: 'var(--font-sans)' },
      '.cm-sd-layout-toolbar .cm-sd-swatch[data-testid="format-color-default"]': { textDecoration: 'line-through', color: 'var(--muted-foreground)' },
      '.cm-sd-layout-toolbar button': {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '28px',
        height: '28px',
        borderRadius: '6px',
        border: 'none',
        background: 'transparent',
        color: 'inherit',
        cursor: 'pointer',
      },
      '.cm-sd-layout-toolbar button:hover:not(:disabled)': { backgroundColor: 'var(--muted)' },
      '.cm-sd-layout-toolbar button:disabled': { opacity: '0.35', cursor: 'not-allowed' },
    }),
  ]
}
