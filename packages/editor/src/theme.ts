import { EditorView } from '@codemirror/view'

// CodeMirror 的主題不用 Tailwind，只吃 ui-kit 的 CSS 變數（token）。
export const editorTheme = EditorView.theme({
  '&': {
    color: 'var(--foreground)',
    backgroundColor: 'transparent',
    fontSize: '15px',
    height: '100%',
  },
  '.cm-scroller': { fontFamily: 'var(--font-sans)', lineHeight: '1.7' },
  '.cm-content': { caretColor: 'var(--foreground)', padding: '24px 0', maxWidth: '820px', margin: '0 auto' },
  '.cm-line': { padding: '0 32px' },
  '&.cm-focused': { outline: 'none' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--foreground)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in oklch, var(--primary) 18%, transparent)',
  },
  '.cm-gutters': { display: 'none' },
})
