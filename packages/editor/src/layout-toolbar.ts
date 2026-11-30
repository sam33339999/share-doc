// 選取後浮出的擺放工具列：告訴你選到了幾個區塊，並提供包成區塊、對齊、並排。
import { StateField, type EditorState } from '@codemirror/state'
import { EditorView, showTooltip, type Tooltip } from '@codemirror/view'
import { blocksInRange, rowFromRange, wrapRange } from './layout-commands'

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
}

const ICONS: Record<string, string> = {
  block: '<rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="3 2"/>',
  left: '<path d="M15 12H3M17 18H3M21 6H3"/>',
  center: '<path d="M17 12H7M19 18H5M21 6H3"/>',
  right: '<path d="M21 12H9M21 18H7M21 6H3"/>',
  row: '<rect x="3" y="4" width="7" height="16" rx="1"/><rect x="14" y="4" width="7" height="16" rx="1"/>',
}

function icon(name: string) {
  return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`
}

function tooltipFor(state: EditorState, labels: LayoutToolbarLabels): Tooltip | null {
  const sel = state.selection.main
  if (sel.empty) return null
  const count = blocksInRange(state, sel.from, sel.to).length
  if (!count) return null
  return {
    pos: sel.head,
    above: sel.head === sel.from,
    strictSide: false,
    arrow: false,
    create: (view) => {
      const dom = document.createElement('div')
      dom.className = 'cm-sd-layout-toolbar'
      dom.dataset.testid = 'layout-toolbar'
      const info = document.createElement('span')
      info.className = 'cm-sd-layout-toolbar-info'
      info.textContent = labels.selected(count)
      dom.appendChild(info)
      const button = (name: string, title: string, run: () => boolean, disabled = false) => {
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
        dom.appendChild(b)
      }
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

export function layoutToolbar(labels: LayoutToolbarLabels) {
  return [
    StateField.define<Tooltip | null>({
      create: (state) => tooltipFor(state, labels),
      update: (value, tr) => (tr.docChanged || tr.selection ? tooltipFor(tr.state, labels) : value),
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
