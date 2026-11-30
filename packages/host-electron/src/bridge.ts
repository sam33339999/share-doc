// main process 端的 IPC 分派：只允許白名單裡的方法，參數型別在這裡檢查。
import type { DesktopBackend } from './backend'

export const CALL_CHANNEL = 'sd:call'
export const UPDATE_CHANNEL = 'sd:update'

function str(v: unknown, name: string): string {
  if (typeof v !== 'string') throw new TypeError(`${name} 必須是字串`)
  return v
}

function num(v: unknown, name: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new TypeError(`${name} 必須是非負整數`)
  return v
}

function bytes(v: unknown, name: string): Uint8Array {
  if (!(v instanceof Uint8Array)) throw new TypeError(`${name} 必須是 Uint8Array`)
  return v
}

export function dispatch(backend: DesktopBackend, method: string, args: unknown[]): unknown {
  switch (method) {
    case 'listWorkspaces':
      return backend.listWorkspaces()
    case 'createWorkspace':
      return backend.createWorkspace(str(args[0], 'name'))
    case 'renameWorkspace':
      return backend.renameWorkspace(str(args[0], 'id'), str(args[1], 'name'))
    case 'openWorkspace':
      return backend.openWorkspace(str(args[0], 'id'))
    case 'openDoc':
      return backend.openDoc(str(args[0], 'docId'))
    case 'pushUpdate':
      return backend.pushUpdate(str(args[0], 'docId'), bytes(args[1], 'update'))
    case 'putBlob':
      return backend.putBlob(bytes(args[0], 'data'), str(args[1], 'mime'))
    case 'getBlob':
      return backend.getBlob(str(args[0], 'id'))
    case 'queryView':
      return backend.queryView(str(args[0], 'dbId'), str(args[1], 'viewId'))
    case 'gifInfo':
      return backend.gifInfo(str(args[0], 'blobId'))
    case 'gifFrame':
      return backend.gifFrame(str(args[0], 'blobId'), num(args[1], 'index'))
    case 'gifThumbnails':
      return backend.gifThumbnails(str(args[0], 'blobId'), num(args[1], 'max'), num(args[2], 'height'))
    case 'checkFormula':
      return backend.checkFormula(str(args[0], 'dbId'), str(args[1], 'expression'))
    default:
      throw new Error(`不允許的方法：${method}`)
  }
}
