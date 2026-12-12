// 觸控裝置上鍵盤上方那排按鈕做的事：螢幕鍵盤沒有 Tab、Ctrl+Z，`/`、`[` 也藏在符號頁裡。
// 都是「對這個編輯器做一件事」的函式，跟顯示方式（原始碼 / 混合）無關；按鈕本身在 app-shell 的 MobileEditBar。
import { startCompletion } from '@codemirror/autocomplete'
import { indentLess, indentMore } from '@codemirror/commands'
import type { EditorView } from '@codemirror/view'
import { yUndoManagerKeymap } from 'y-codemirror.next'

export const TOUCH_ACTIONS = ['slash', 'link', 'task', 'outdent', 'indent', 'undo', 'redo'] as const
export type TouchAction = (typeof TOUCH_ACTIONS)[number]

const TASK = /^(\s*)([-*+]|\d+[.)])\s+\[[ xX]\]\s?/
const BULLET = /^(\s*)([-*+]|\d+[.)])\s+/

/**
 * 這一行切換成待辦事項 `- [ ] `：一般的行、清單項目 → 待辦；已經是待辦 → 拿掉核取方塊（留下清單項目）。
 * 回傳新的那一行，和游標要往右移多少（負的是往左）。
 */
export function toggleTaskLine(line: string): { text: string; shift: number } {
  const task = TASK.exec(line)
  if (task) {
    const head = `${task[1]}${task[2]} `
    return { text: head + line.slice(task[0].length), shift: head.length - task[0].length }
  }
  const bullet = BULLET.exec(line)
  if (bullet) {
    const head = `${bullet[0]}[ ] `
    return { text: head + line.slice(bullet[0].length), shift: 4 }
  }
  const indent = /^\s*/.exec(line)![0]
  return { text: `${indent}- [ ] ${line.slice(indent.length)}`, shift: 6 }
}

function toggleTask(view: EditorView): boolean {
  const { state } = view
  const sel = state.selection.main
  const first = state.doc.lineAt(sel.from).number
  const last = state.doc.lineAt(sel.to).number
  const changes = []
  let headShift = 0
  let anchorShift = 0
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n)
    const { text, shift } = toggleTaskLine(line.text)
    changes.push({ from: line.from, to: line.to, insert: text })
    // 游標在這一行（或後面的行）：跟著往右／左移，但不會跑到這一行前面
    const move = (pos: number) => (pos >= line.from ? Math.max(shift, line.from - pos) : 0)
    headShift += move(sel.head)
    anchorShift += move(sel.anchor)
  }
  view.dispatch({ changes, selection: { anchor: sel.anchor + anchorShift, head: sel.head + headShift }, userEvent: 'input', scrollIntoView: true })
  return true
}

/** 在游標打一段字（當成使用者打的，自動完成才會跟著出現），再把選單叫出來。 */
function typeAndComplete(view: EditorView, text: string): boolean {
  const tr = view.state.replaceSelection(text)
  view.dispatch({ ...tr, userEvent: 'input.type', scrollIntoView: true })
  startCompletion(view)
  return true
}

/** `/` 選單：前面要是行首或空白才會出現，游標前面有字就先補一個空白。 */
function openSlashMenu(view: EditorView): boolean {
  const { from } = view.state.selection.main
  const before = view.state.sliceDoc(Math.max(0, from - 1), from)
  return typeAndComplete(view, before && !/\s/.test(before) ? ' /' : '/')
}

const yKey = (key: string) => yUndoManagerKeymap.find((k) => k.key === key)?.run

/** 對編輯器做一個觸控按鈕的動作；唯讀的編輯器不做。做完焦點留在編輯器（鍵盤不會收起來）。 */
export function runTouchAction(view: EditorView, action: TouchAction): boolean {
  if (view.state.readOnly) return false
  const done =
    action === 'slash' ? openSlashMenu(view)
    : action === 'link' ? typeAndComplete(view, '[[')
    : action === 'task' ? toggleTask(view)
    : action === 'indent' ? indentMore(view)
    : action === 'outdent' ? indentLess(view)
    : action === 'undo' ? (yKey('Mod-z')?.(view) ?? false)
    : (yKey('Mod-Shift-z')?.(view) ?? false)
  view.focus()
  return done
}
