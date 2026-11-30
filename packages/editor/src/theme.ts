import { EditorView } from '@codemirror/view'

// CodeMirror 的主題不用 Tailwind，只吃 ui-kit 的 CSS 變數（token）。
// `cm-sd-*` 是穩定的語意 class，進階使用者可以用自訂 CSS 覆蓋。
export const editorTheme = EditorView.theme({
  '&': { color: 'var(--foreground)', backgroundColor: 'transparent', fontSize: '15px', height: '100%' },
  '.cm-scroller': { fontFamily: 'var(--font-sans)', lineHeight: '1.75' },
  '.cm-content': { caretColor: 'var(--foreground)', padding: '24px 0 40vh', maxWidth: '820px', margin: '0 auto' },
  '.cm-line': { padding: '0 32px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--foreground)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in oklch, var(--primary) 18%, transparent)',
  },
  '.cm-gutters': { display: 'none' },
  '.cm-placeholder': { color: 'var(--muted-foreground)' },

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
  '.cm-sd-quote': { borderLeft: '3px solid var(--border)', paddingLeft: '29px !important', color: 'var(--muted-foreground)' },
  '.cm-sd-hr': { position: 'relative' },
  '.cm-sd-hr::after': {
    content: '""',
    position: 'absolute',
    left: '32px',
    right: '32px',
    top: '50%',
    borderTop: '1px solid var(--border)',
  },
  '.cm-sd-codeblock': { fontFamily: 'var(--font-mono)', fontSize: '0.88em', backgroundColor: 'var(--muted)' },
  '.cm-sd-bullet': { color: 'var(--muted-foreground)', display: 'inline-block', width: '0.9em' },
  '.cm-sd-checkbox': { margin: '0 0.4em 0 0', verticalAlign: 'middle', cursor: 'pointer', accentColor: 'var(--primary)' },
  '.cm-sd-image img': { maxWidth: '100%', borderRadius: '6px', display: 'block', margin: '8px 0' },
  '.cm-sd-media': { display: 'block' },
  '.cm-sd-image-missing': { color: 'var(--muted-foreground)', fontSize: '0.9em' },
  '.cm-sd-mermaid': {
    padding: '12px 32px',
    cursor: 'text',
    overflowX: 'auto',
    '--pele-bg': 'transparent',
    '--pele-fg': 'var(--foreground)',
    '--pele-accent': 'var(--primary)',
    '--pele-font': 'var(--font-sans)',
  },
  '.cm-sd-mermaid svg': { maxWidth: '100%', height: 'auto' },
  '.cm-sd-mermaid-error pre': {
    color: 'var(--destructive)',
    fontFamily: 'var(--font-mono)',
    fontSize: '0.85em',
    whiteSpace: 'pre-wrap',
    margin: '0',
  },
  '.cm-tooltip-autocomplete': {
    backgroundColor: 'var(--popover)',
    color: 'var(--popover-foreground)',
    border: '1px solid var(--border)',
    borderRadius: '8px',
  },
})
