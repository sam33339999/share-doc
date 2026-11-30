import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import { fileDrop } from '../src/file-drop'

const file = (name: string, type: string) => new File([new Uint8Array([1, 2, 3])], name, { type })

function make(doc: string, upload: (f: File) => Promise<string | null>) {
  const parent = document.createElement('div')
  document.body.appendChild(parent)
  return new EditorView({ parent, state: EditorState.create({ doc, selection: { anchor: doc.length }, extensions: [fileDrop(upload)] }) })
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 10))
}

describe('fileDrop：貼上和拖曳檔案', () => {
  it('貼上：每個檔案上傳後在游標處插入回傳的 Markdown', async () => {
    const uploaded: string[] = []
    const v = make('前面 ', async (f) => {
      uploaded.push(f.name)
      return f.type.startsWith('image/') ? `![${f.name}](blob:x)` : null // 失敗的不插入
    })
    const dt = new DataTransfer()
    dt.items.add(file('a.png', 'image/png'))
    dt.items.add(file('b.pdf', 'application/pdf'))
    dt.items.add(file('c.gif', 'image/gif'))
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    v.contentDOM.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    await until(() => v.state.doc.toString().includes('c.gif'))
    expect(uploaded).toEqual(['a.png', 'b.pdf', 'c.gif'])
    expect(v.state.doc.toString()).toBe('前面 ![a.png](blob:x)\n![c.gif](blob:x)')
    expect(v.state.selection.main.head).toBe(v.state.doc.length)
    v.destroy()
  })

  it('沒有檔案的貼上（一般文字）交給 CodeMirror 照常貼上，不會上傳', () => {
    let called = false
    const v = make('', async () => {
      called = true
      return 'x'
    })
    const dt = new DataTransfer()
    dt.setData('text/plain', 'hello')
    v.contentDOM.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    expect(called).toBe(false)
    expect(v.state.doc.toString()).toBe('hello')
    v.destroy()
  })

  it('拖曳：插入在放開的位置；上傳期間文件變短也不會出錯', async () => {
    let release!: () => void
    const v = make('0123456789', () => new Promise((r) => (release = () => r('[f](blob:y)'))))
    const dt = new DataTransfer()
    dt.items.add(file('f.txt', 'text/plain'))
    // 放在文件最後（用實際的座標），游標在開頭：要插入在放開的位置，不是游標的位置
    v.dispatch({ selection: { anchor: 0 } })
    const end = v.coordsAtPos(10)!
    const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: end.right + 1, clientY: (end.top + end.bottom) / 2 })
    v.contentDOM.dispatchEvent(ev)
    expect(ev.defaultPrevented).toBe(true)
    v.dispatch({ changes: { from: 0, to: 10, insert: '短' } }) // 上傳期間被改短
    release()
    await until(() => v.state.doc.toString().includes('blob:y'))
    expect(v.state.doc.toString()).toBe('短[f](blob:y)')
    v.destroy()
  })
})
