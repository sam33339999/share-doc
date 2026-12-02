// HTML 頁面的原始碼編輯器：HTML（含 <style>、<script> 裡的 CSS、JS）語法上色和標籤補完。
import { html } from '@codemirror/lang-html'
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

// 中間色調：淺色和深色主題都看得清楚
const style = HighlightStyle.define([
  { tag: [t.tagName, t.angleBracket], color: '#3b82f6' },
  { tag: t.attributeName, color: '#a855f7' },
  { tag: [t.attributeValue, t.string], color: '#16a34a' },
  { tag: [t.comment, t.meta, t.documentMeta], color: 'var(--muted-foreground)', fontStyle: 'italic' },
  { tag: [t.keyword, t.operatorKeyword, t.controlKeyword, t.definitionKeyword, t.modifier], color: '#db2777' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: '#ea580c' },
  { tag: [t.propertyName, t.className], color: '#0891b2' },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: '#ca8a04' },
])

/** 給 MarkdownEditor 的 `language`：HTML 原始碼。 */
export function htmlLanguage(): Extension {
  return [
    html({ autoCloseTags: true }),
    syntaxHighlighting(style),
    EditorView.theme({ '.cm-scroller': { fontFamily: 'var(--font-mono)', fontSize: '13px', fontVariantLigatures: 'none' } }),
    EditorView.editorAttributes.of({ class: 'cm-sd-source cm-sd-html' }),
  ]
}
