import { EditorView } from '@codemirror/view'
import { runTouchAction, toggleMark, TOUCH_ACTIONS, type TouchAction } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import { Bold, IndentDecrease, IndentIncrease, KeyboardOff, Link2, ListTodo, Redo2, Slash, Undo2, type LucideIcon } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'

const ICONS: Record<TouchAction, LucideIcon> = { slash: Slash, link: Link2, task: ListTodo, outdent: IndentDecrease, indent: IndentIncrease, undo: Undo2, redo: Redo2 }

/** 這個元素所在的編輯器（可以編輯的才算）。 */
function editableViewOf(el: EventTarget | null): EditorView | null {
  const content = el instanceof HTMLElement ? el.closest<HTMLElement>('.cm-content') : null
  if (!content?.closest('[data-editor-display]')) return null
  const view = EditorView.findFromDOM(content)
  return view && !view.state.readOnly ? view : null
}

/** 現在有焦點、可以編輯的正文編輯器（沒有就是 null）。 */
function useFocusedEditor(): EditorView | null {
  const [view, setView] = useState<EditorView | null>(null)
  useEffect(() => {
    const update = () => setView(editableViewOf(document.activeElement))
    update()
    document.addEventListener('focusin', update)
    document.addEventListener('focusout', update)
    return () => {
      document.removeEventListener('focusin', update)
      document.removeEventListener('focusout', update)
    }
  }, [])
  return view
}

function BarButton({ label, testId, onRun, children }: { label: string; testId: string; onRun: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="flex h-11 min-w-10 shrink-0 items-center justify-center rounded-md text-foreground active:bg-muted"
      aria-label={label}
      title={label}
      // 不讓按鈕搶走焦點：焦點留在編輯器，螢幕鍵盤才不會收起來、游標也不會跑掉
      tabIndex={-1}
      onClick={onRun}
      data-testid={testId}
    >
      {children}
    </button>
  )
}

/**
 * 手機版面：正在編輯正文時，鍵盤上方的一排按鈕（`/` 選單、`[[` 連結、待辦事項、縮排、粗體、復原／重做、收起鍵盤）。
 * 螢幕鍵盤沒有 Tab 和 Ctrl+Z，`/`、`[` 也要切到符號頁才打得到。
 * 動作對「現在有焦點的編輯器」做，所以每種編輯模式（原始碼、混合）、資料列正文都一樣。
 */
export function MobileEditBar() {
  const t = useT()
  const view = useFocusedEditor()
  if (!view) return null
  return (
    <div
      className="sd-edit-bar flex shrink-0 items-center border-t bg-background"
      role="toolbar"
      aria-label={t('mobile.editBar')}
      // 按下去時不要把焦點從編輯器移走（滑鼠和觸控都是在 pointerdown / mousedown 換焦點）
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      data-region="edit-bar"
      data-testid="mobile-edit-bar"
    >
      {/* 按鈕放不下時左右捲；收起鍵盤固定在最右邊 */}
      <div className="sd-edit-bar-scroll flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-1">
        {TOUCH_ACTIONS.map((a) => {
          const Icon = ICONS[a]
          return (
            <BarButton key={a} label={t(`mobile.actions.${a}`)} testId={`edit-${a}`} onRun={() => runTouchAction(view, a)}>
              <Icon className="size-5" />
            </BarButton>
          )
        })}
        <BarButton
          label={t('mobile.bold')}
          testId="edit-bold"
          onRun={() => {
            toggleMark(view, 'bold')
            view.focus()
          }}
        >
          <Bold className="size-5" />
        </BarButton>
      </div>
      <div className="shrink-0 border-l px-1">
        <BarButton label={t('mobile.hideKeyboard')} testId="edit-hide-keyboard" onRun={() => view.contentDOM.blur()}>
          <KeyboardOff className="size-5" />
        </BarButton>
      </div>
    </div>
  )
}
