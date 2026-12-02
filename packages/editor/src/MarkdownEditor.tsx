import { defaultKeymap, indentWithTab } from '@codemirror/commands'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorState, type Extension } from '@codemirror/state'
import { drawSelection, EditorView, keymap, placeholder } from '@codemirror/view'
import { useEffect, useRef } from 'react'
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next'
import type { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { codeBlockHighlighting } from './code-blocks'
import { editorTheme } from './theme'

export interface MarkdownEditorProps {
  /** 要綁定的 Y.Text（Note Doc 的 `body`）。 */
  text: Y.Text
  /** 共編時的游標和選取範圍（別人的會畫出來，自己的會送出去）；沒有時只做本地編輯。 */
  awareness?: Awareness | null
  placeholder?: string
  /** 額外的 CodeMirror extension（live preview 等）。 */
  extensions?: Extension[]
  /** 換掉預設的 Markdown 語言（例如 HTML 頁面的原始碼用 `htmlLanguage()`）；給了就不做 Markdown 的程式碼區塊上色。 */
  language?: Extension
  autoFocus?: boolean
  className?: string
  /** 取得 EditorView（右鍵選單等需要直接操作編輯器時使用）。 */
  onView?: (view: EditorView | null) => void
}

export function MarkdownEditor({ text, awareness = null, placeholder: ph, extensions = [], language, autoFocus, className, onView }: MarkdownEditorProps) {
  const host = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!host.current) return
    const undoManager = new Y.UndoManager(text)
    const view = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: text.toString(),
        extensions: [
          // 復原和重做交給 Y.UndoManager（只復原自己的修改），不用 CodeMirror 的 history。
          keymap.of([...yUndoManagerKeymap, ...defaultKeymap, indentWithTab]),
          drawSelection(),
          EditorView.lineWrapping,
          // 不要內建的 HTML 標籤補完：自動完成只留我們自己的來源（[[、/）。
          language ?? markdown({ base: markdownLanguage, completeHTMLTags: false }),
          yCollab(text, awareness, { undoManager }),
          language ? [] : codeBlockHighlighting(),
          editorTheme,
          ph ? placeholder(ph) : [],
          ...extensions,
        ],
      }),
    })
    if (autoFocus) view.focus()
    onView?.(view)
    return () => {
      onView?.(null)
      view.destroy()
      undoManager.destroy()
    }
    // extensions 只在建立時讀取；要換 extension 請換 key 重建元件。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, awareness])

  return <div ref={host} className={className} data-region="editor" data-testid="markdown-editor" />
}
