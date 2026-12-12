import { EditorView } from '@codemirror/view'

// CodeMirror 的主題不用 Tailwind，只吃 ui-kit 的 CSS 變數（token）。
// `cm-sd-*` 是穩定的語意 class，進階使用者可以用自訂 CSS 覆蓋。
export const editorTheme = EditorView.theme({
  '&': { color: 'var(--foreground)', backgroundColor: 'transparent', fontSize: '15px', height: '100%' },
  '.cm-scroller': { fontFamily: 'var(--font-sans)', lineHeight: '1.75' },
  '.cm-content': { caretColor: 'var(--foreground)', padding: '24px 0 40vh', maxWidth: '820px', margin: '0 auto' },
  // 左右留白：--sd-gutter（手機版面比較窄，見 ui-kit 的 mobile.css）
  '.cm-line': { padding: '0 var(--sd-gutter, 32px)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--foreground)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in oklch, var(--primary) 18%, transparent)',
  },
  '.cm-gutters': { display: 'none' },
  '.cm-placeholder': { color: 'var(--muted-foreground)' },

  // 共編：別人的游標（y-codemirror.next 畫的）。名字標籤平常淡淡顯示，滑過去才完整顯示
  '.cm-ySelectionInfo': {
    fontFamily: 'var(--font-sans)',
    fontSize: '11px',
    fontWeight: '500',
    lineHeight: '1.4',
    top: '-1.45em',
    padding: '0 4px',
    borderRadius: '3px 3px 3px 0',
    opacity: '0.85',
  },
  '.cm-ySelectionCaret': { borderLeftWidth: '2px', borderRightWidth: '0', marginLeft: '-1px', marginRight: '-1px' },

  // 標題
  '.cm-sd-h': { fontWeight: '650', lineHeight: '1.35' },
  '.cm-sd-h1': { fontSize: '1.9em', paddingTop: '0.6em' },
  '.cm-sd-h2': { fontSize: '1.5em', paddingTop: '0.5em' },
  '.cm-sd-h3': { fontSize: '1.25em', paddingTop: '0.4em' },
  '.cm-sd-h4, .cm-sd-h5, .cm-sd-h6': { fontSize: '1.05em' },

  // 行內
  '.cm-sd-strong': { fontWeight: '650' },
  '.cm-sd-em': { fontStyle: 'italic' },
  '.cm-sd-strike, .cm-sd-done': { textDecoration: 'line-through', color: 'var(--muted-foreground)' },
  '.cm-sd-code': {
    fontFamily: 'var(--font-mono)',
    fontSize: '0.9em',
    backgroundColor: 'var(--muted)',
    borderRadius: '4px',
    padding: '0.1em 0.3em',
  },
  '.cm-sd-link, .cm-sd-wikilink': {
    color: 'var(--primary)',
    textDecoration: 'underline',
    textDecorationColor: 'color-mix(in oklch, var(--primary) 40%, transparent)',
    textUnderlineOffset: '3px',
    cursor: 'pointer',
  },
  '.cm-sd-wikilink': { textDecorationStyle: 'dotted' },

  // 區塊
  '.cm-sd-quote': { borderLeft: '3px solid var(--border)', paddingLeft: 'calc(var(--sd-gutter, 32px) - 3px) !important', color: 'var(--muted-foreground)' },
  '.cm-sd-hr': { position: 'relative' },
  '.cm-sd-hr::after': {
    content: '""',
    position: 'absolute',
    left: 'var(--sd-gutter, 32px)',
    right: 'var(--sd-gutter, 32px)',
    top: '50%',
    borderTop: '1px solid var(--border)',
  },
  '.cm-sd-codeblock': { fontFamily: 'var(--font-mono)', fontSize: '0.88em', backgroundColor: 'var(--muted)' },
  '.cm-sd-bullet': { color: 'var(--muted-foreground)', display: 'inline-block', width: '0.9em' },
  '.cm-sd-checkbox': { margin: '0 0.4em 0 0', verticalAlign: 'middle', cursor: 'pointer', accentColor: 'var(--primary)' },
  '.cm-sd-image img': { maxWidth: '100%', borderRadius: '6px', display: 'block', margin: '8px 0' },
  '.cm-sd-media': { display: 'block' },
  // 可以調整大小時外框縮到跟內容一樣大，把手才會在圖片的右下角
  '.cm-sd-image.sd-image-resizable': { display: 'inline-block', position: 'relative', maxWidth: '100%', verticalAlign: 'top', margin: '8px 0' },
  '.cm-sd-image.sd-image-resizable img': { margin: 0 },
  '.cm-sd-image-missing': { color: 'var(--muted-foreground)', fontSize: '0.9em' },
  '.cm-sd-mermaid': {
    padding: '12px var(--sd-gutter, 32px)',
    cursor: 'text',
    overflowX: 'auto',
    '--pele-bg': 'transparent',
    '--pele-fg': 'var(--foreground)',
    '--pele-accent': 'var(--primary)',
    '--pele-font': 'var(--font-sans)',
  },
  '.cm-sd-mermaid svg': { maxWidth: '100%', height: 'auto' },
  // 圖表引擎還在載入：先佔一塊高度，載完不會整頁跳動太多
  '.cm-sd-mermaid-loading': { minHeight: '6rem', borderRadius: '6px', background: 'var(--muted)' },
  '.cm-sd-mermaid-error pre': {
    color: 'var(--destructive)',
    fontFamily: 'var(--font-mono)',
    fontSize: '0.85em',
    whiteSpace: 'pre-wrap',
    margin: '0',
  },

  // 自動完成選單（/ 指令、[[ 頁面）：跟 ui-kit 的 popover / command 一樣的樣子。
  // 選擇器比 CodeMirror 的 base theme 多一層，才蓋得過預設的藍底白字。
  '.cm-tooltip.cm-tooltip-autocomplete': {
    backgroundColor: 'var(--popover)',
    color: 'var(--popover-foreground)',
    border: '1px solid var(--border)',
    borderRadius: '10px',
    boxShadow: '0 12px 32px -8px rgb(0 0 0 / 0.18), 0 4px 10px -4px rgb(0 0 0 / 0.1)',
    padding: '4px',
    overflow: 'hidden',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--font-sans)',
    minWidth: '260px',
    maxWidth: 'min(360px, 92vw)',
    maxHeight: '340px',
    scrollbarWidth: 'thin',
    scrollPaddingBlock: '4px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    padding: '5px 8px',
    borderRadius: '6px',
    fontSize: '14px',
    lineHeight: '1.4',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--accent)',
    color: 'var(--accent-foreground)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > completion-section': {
    display: 'block',
    padding: '8px 8px 4px',
    border: 'none',
    opacity: '1',
    fontSize: '12px',
    fontWeight: '500',
    lineHeight: '1.4',
    color: 'var(--muted-foreground)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > completion-section:not(:first-child)': {
    marginTop: '4px',
    borderTop: '1px solid var(--border)',
  },
  '.cm-sd-slash-icon': {
    display: 'grid',
    placeItems: 'center',
    flexShrink: '0',
    width: '28px',
    height: '28px',
    borderRadius: '6px',
    border: '1px solid var(--border)',
    backgroundColor: 'var(--background)',
    color: 'var(--muted-foreground)',
  },
  'li[aria-selected] .cm-sd-slash-icon': { color: 'var(--foreground)' },
  '.cm-tooltip-autocomplete .cm-completionLabel': { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' },
  '.cm-tooltip-autocomplete .cm-completionMatchedText': { textDecoration: 'none', fontWeight: '600' },
  '.cm-tooltip-autocomplete .cm-completionDetail': {
    marginLeft: 'auto',
    fontStyle: 'normal',
    fontFamily: 'var(--font-mono)',
    fontSize: '11px',
    color: 'var(--muted-foreground)',
    backgroundColor: 'var(--muted)',
    borderRadius: '4px',
    padding: '1px 6px',
    whiteSpace: 'nowrap',
  },
})
