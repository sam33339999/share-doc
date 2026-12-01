// 貼上或拖曳檔案（圖片、GIF、其他附件）：交給 upload 存成 blob，在游標（或放開的位置）插入它回傳的 Markdown。
// 混合模式（livePreview 裡）、原始碼模式、分割模式都用這一個 extension，行為一致。
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

/** 存好檔案後回傳要插入的 Markdown（例如 `![a.png](blob:…)`）；失敗時回傳 null。 */
export type UploadFile = (file: File) => Promise<string | null>

export function fileDrop(upload: UploadFile): Extension {
  const insertFiles = (view: EditorView, files: File[], pos: number) => {
    void (async () => {
      const parts: string[] = []
      for (const f of files) {
        const md = await upload(f)
        if (md) parts.push(md)
      }
      if (parts.length) {
        // 上傳期間文件可能被改過（例如同步進來的修改），位置不能超過目前的長度
        const at = Math.min(pos, view.state.doc.length)
        const insert = parts.join('\n')
        view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length } })
      }
    })()
    return true
  }
  return EditorView.domEventHandlers({
    paste(e, view) {
      const files = [...(e.clipboardData?.files ?? [])]
      if (!files.length) return false
      e.preventDefault()
      if (view.state.readOnly) return true // 唯讀：不上傳也不插入
      return insertFiles(view, files, view.state.selection.main.head)
    },
    drop(e, view) {
      const files = [...(e.dataTransfer?.files ?? [])]
      if (!files.length) return false
      e.preventDefault()
      if (view.state.readOnly) return true
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }) ?? view.state.selection.main.head
      return insertFiles(view, files, pos)
    },
  })
}
