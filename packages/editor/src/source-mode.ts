// 原始碼模式：不做 live preview，只有 Markdown 語法上色。
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

const style = HighlightStyle.define([
  { tag: t.heading, fontWeight: '650', color: 'var(--foreground)' },
  { tag: t.strong, fontWeight: '650' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
  { tag: [t.link, t.url], color: 'var(--primary)' },
  { tag: t.monospace, fontFamily: 'var(--font-mono)' },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: 'var(--muted-foreground)' },
  { tag: t.quote, color: 'var(--muted-foreground)' },
])

export const sourceMode = [
  syntaxHighlighting(style),
  // 關閉連字：避免 --> 被顯示成箭頭符號，看起來像打錯
  EditorView.theme({ '.cm-scroller': { fontFamily: 'var(--font-mono)', fontSize: '14px', fontVariantLigatures: 'none' } }),
  EditorView.editorAttributes.of({ class: 'cm-sd-source' }),
]
