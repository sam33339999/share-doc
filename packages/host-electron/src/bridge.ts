// main process 端的 IPC 分派：只允許白名單裡的方法，參數型別在這裡檢查。
import { isAiSlot, parseRoute, validateAiRequest, type AiResponse, type AiSlot, type ExportedFile } from '@share-doc/host-api'
import { DesktopBackend } from './backend'

/** 需要使用者互動的部分（選資料夾）。Electron 用 dialog，測試時直接給路徑。 */
export interface Dialogs {
  pickExportDir(): Promise<string | null>
  pickImportDir(): Promise<string | null>
  pickMirrorDir(): Promise<string | null>
  /** 開新視窗，打開這個路由（`#/<工作區>/<頁面>`）。 */
  openWindow?(hash: string): void
}

export const CALL_CHANNEL = 'sd:call'
export const UPDATE_CHANNEL = 'sd:update'
export const SYNC_STATUS_CHANNEL = 'sd:sync-status'
export const AWARENESS_CHANNEL = 'sd:awareness'
/** main → renderer：要這個視窗換到某個路由（hash）。 */
export const NAVIGATE_CHANNEL = 'sd:navigate'

/** main → renderer：AI 串流的一段文字 `(id, text)`；`text` 是 null 代表這個串流結束了（之後不會再有）。 */
export const AI_STREAM_CHANNEL = 'sd:ai-stream'

/**
 * AI 串流（main process 端）。一般的呼叫是一問一答（dispatch），串流要一段一段推給 renderer，所以另外處理：
 * renderer 自己取一個 id 呼叫 `aiStream`，main 用 `emit(id, text)` 把每一段送回同一個視窗，最後送 `emit(id, null)`；
 * `aiStreamCancel` 中止。`owner` 是視窗（webContents）的 id：一個視窗不能中止別的視窗的串流，視窗關掉時全部中止。
 */
export function createAiStreams(backend: Pick<DesktopBackend, 'aiStream'>) {
  const active = new Map<string, AbortController>()
  const keyOf = (owner: number, id: string) => `${owner}:${id}`
  return {
    async start(owner: number, id: unknown, req: unknown, emit: (id: string, text: string | null) => void): Promise<AiResponse> {
      const sid = str(id, 'id')
      const r = validateAiRequest(req)
      const key = keyOf(owner, sid)
      if (active.has(key)) throw new Error(`串流 id 重複：${sid}`)
      const ctrl = new AbortController()
      active.set(key, ctrl)
      try {
        return await backend.aiStream(r, (text) => emit(sid, text), ctrl.signal)
      } finally {
        active.delete(key)
        emit(sid, null)
      }
    },
    cancel(owner: number, id: unknown) {
      active.get(keyOf(owner, str(id, 'id')))?.abort()
    },
    /** 視窗關掉：它的串流都中止。 */
    cancelOwner(owner: number) {
      for (const [k, c] of active) if (k.startsWith(`${owner}:`)) c.abort()
    },
    get size() {
      return active.size
    },
  }
}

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

function slot(v: unknown): AiSlot {
  if (!isAiSlot(v)) throw new TypeError('slot 不對')
  return v
}

function files(v: unknown): ExportedFile[] {
  if (!Array.isArray(v)) throw new TypeError('files 必須是陣列')
  return v.map((f) => ({ path: str((f as ExportedFile)?.path, 'path'), data: bytes((f as ExportedFile)?.data, 'data') }))
}

export async function dispatch(backend: DesktopBackend, method: string, args: unknown[], dialogs?: Dialogs): Promise<unknown> {
  switch (method) {
    case 'openWindow': {
      const hash = str(args[0], 'hash')
      if (!parseRoute(hash)) throw new TypeError(`不是路由：${hash}`)
      if (!dialogs?.openWindow) throw new Error('不支援開新視窗')
      return dialogs.openWindow(hash)
    }
    case 'search':
      return backend.search(str(args[0], 'query'), args[1] === undefined ? 50 : num(args[1], 'limit'))
    case 'getSyncConfig':
      return backend.getSyncConfig()
    case 'setSyncConfig': {
      const c = args[0] as { url?: unknown; room?: unknown } | null
      return backend.setSyncConfig(c === null ? null : { url: str(c?.url, 'url'), room: str(c?.room, 'room') })
    }
    case 'getGitHubConfig':
      return backend.getGitHubConfig()
    case 'setGitHubConfig': {
      const c = args[0] as { repo?: unknown; branch?: unknown; autoPush?: unknown; token?: unknown } | null
      if (c === null) return backend.setGitHubConfig(null)
      return backend.setGitHubConfig({
        repo: str(c?.repo, 'repo'),
        branch: str(c?.branch, 'branch'),
        autoPush: c?.autoPush === true,
        token: c?.token === undefined ? undefined : str(c.token, 'token'),
      })
    }
    case 'pushToGitHub':
      return backend.pushToGitHub()
    case 'importFromGitHub': {
      const i = args[0] as { repo?: unknown; branch?: unknown; token?: unknown }
      return backend.importFromGitHub({
        repo: str(i?.repo, 'repo'),
        branch: i?.branch === undefined ? undefined : str(i.branch, 'branch'),
        token: i?.token === undefined ? undefined : str(i.token, 'token'),
      })
    }
    case 'getMirror':
      return backend.getMirror()
    case 'setMirror': {
      if (args[0] !== true) return backend.setMirror(null)
      const dir = await dialogs?.pickMirrorDir()
      return dir ? backend.setMirror(dir) : null
    }
    case 'getSyncStatus':
      return backend.syncStatus()
    case 'relayAccount':
      return backend.relayAccount(str(args[0], 'url'))
    case 'relayLogin':
      return backend.relayLogin(str(args[0], 'url'), str(args[1], 'email'), str(args[2], 'password'))
    case 'relayRegister': {
      const i = args[1] as { email?: unknown; password?: unknown; name?: unknown; invite?: unknown }
      return backend.relayRegister(str(args[0], 'url'), {
        email: str(i?.email, 'email'),
        password: str(i?.password, 'password'),
        name: str(i?.name, 'name'),
        invite: i?.invite === undefined || i.invite === null ? undefined : str(i.invite, 'invite'),
      })
    }
    case 'relayLogout':
      return backend.relayLogout(str(args[0], 'url'))
    case 'relayCall': {
      const m = str(args[1], 'method')
      if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(m)) throw new TypeError(`不支援的 method：${m}`)
      return backend.relayCall(str(args[0], 'url'), m as 'GET', str(args[2], 'path'), args[3])
    }
    case 'e2eeLinkKey':
      return backend.e2eeLinkKey(str(args[0], 'docId'))
    case 'e2eeAddLink':
      return backend.e2eeAddLink(str(args[0], 'url'), str(args[1], 'room'), str(args[2], 'code'), str(args[3], 'key'))
    case 'e2eeRequestDevice':
      return backend.e2eeRequestDevice(str(args[0], 'url'))
    case 'e2eeCheckDevice':
      return backend.e2eeCheckDevice(str(args[0], 'url'), str(args[1], 'id'))
    case 'e2eeDeviceRequests':
      return backend.e2eeDeviceRequests(str(args[0], 'url'))
    case 'e2eeApproveDevice':
      return backend.e2eeApproveDevice(str(args[0], 'url'), str(args[1], 'id'))
    case 'e2eeRejectDevice':
      return backend.e2eeRejectDevice(str(args[0], 'url'), str(args[1], 'id'))
    case 'relayBackup':
      return backend.relayBackup()
    case 'relayMove':
      return backend.relayMove(str(args[0], 'url'), args[1] === undefined ? undefined : str(args[1], 'room'))
    case 'relayMagicLink':
      return backend.relayMagicLink(str(args[0], 'url'), str(args[1], 'email'))
    case 'relayMagicPoll':
      return backend.relayMagicPoll(str(args[0], 'url'), str(args[1], 'id'))
    case 'deleteWorkspace':
      return backend.deleteWorkspace(str(args[0], 'id'))
    case 'leaveWorkspace':
      return backend.leaveWorkspace()
    case 'relaySharedNodes':
      return backend.relaySharedNodes()
    case 'e2eeStatus':
      return backend.e2eeStatus(str(args[0], 'url'))
    case 'e2eeSetup':
      return backend.e2eeSetup(str(args[0], 'url'))
    case 'e2eeRestore':
      return backend.e2eeRestore(str(args[0], 'url'), str(args[1], 'code'))
    case 'e2eeEnable':
      return backend.e2eeEnable()
    case 'e2eeTokenKey':
      return backend.e2eeTokenKey(str(args[0], 'url'), str(args[1], 'tokenId'))
    case 'sendAwareness':
      return backend.sendAwareness(bytes(args[0], 'payload'))
    case 'cardPages':
      return backend.cardPages(args[0] === undefined || args[0] === null ? 2000 : num(args[0], 'limit'))
    case 'openTasks':
      return backend.openTasks(args[0] === undefined || args[0] === null ? 500 : num(args[0], 'limit'))
    case 'backlinks':
      return backend.backlinks(str(args[0], 'title'))
    case 'listVersions':
      return backend.listVersions(str(args[0], 'docId'))
    case 'getVersion':
      return backend.getVersion(str(args[0], 'id'))
    case 'saveVersion': {
      const kind = str(args[1], 'kind')
      if (kind !== 'manual' && kind !== 'restore') throw new TypeError(`不支援的版本種類：${kind}`)
      return backend.saveVersion(str(args[0], 'docId'), kind, args[2] === undefined || args[2] === null ? undefined : str(args[2], 'name'))
    }
    case 'renameVersion':
      return backend.renameVersion(str(args[0], 'id'), args[1] === null ? null : str(args[1], 'name'))
    case 'deleteVersion':
      return backend.deleteVersion(str(args[0], 'id'))
    case 'exportFiles':
      return backend.exportFiles()
    case 'exportWorkspace': {
      const dir = await dialogs?.pickExportDir()
      return dir ? backend.exportTo(dir) : null
    }
    case 'importWorkspace': {
      const input = args[0] as { name?: unknown; files?: unknown } | undefined
      if (input) return backend.importFiles(str(input.name, 'name'), files(input.files))
      const dir = await dialogs?.pickImportDir()
      return dir ? backend.importFiles(DesktopBackend.folderName(dir), DesktopBackend.readDir(dir)) : null
    }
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
    case 'blobStatus': {
      if (!Array.isArray(args[0])) throw new TypeError('ids 必須是陣列')
      return backend.blobStatus(args[0].map((x, i) => str(x, `ids[${i}]`)))
    }
    case 'collectUnusedBlobs': {
      const o = (args[0] ?? {}) as { now?: unknown; graceMs?: unknown }
      return backend.collectUnusedBlobs({
        now: o.now === undefined ? undefined : num(o.now, 'now'),
        graceMs: o.graceMs === undefined ? undefined : num(o.graceMs, 'graceMs'),
      })
    }
    case 'queryView':
      return backend.queryView(str(args[0], 'dbId'), str(args[1], 'viewId'))
    case 'gifInfo':
      return backend.gifInfo(str(args[0], 'blobId'))
    case 'gifFrame':
      return backend.gifFrame(str(args[0], 'blobId'), num(args[1], 'index'))
    case 'gifThumbnails':
      return backend.gifThumbnails(str(args[0], 'blobId'), num(args[1], 'max'), num(args[2], 'height'))
    case 'aiConnection':
      return backend.aiConnection(slot(args[0]))
    case 'aiSaveConnection':
      return backend.aiSaveConnection(slot(args[0]), str(args[1], 'baseUrl'), args[2] === null ? null : str(args[2], 'key'))
    case 'aiForget':
      return backend.aiForget(slot(args[0]))
    case 'aiRequest':
      return backend.aiRequest(validateAiRequest(args[0]))
    case 'checkFormula':
      return backend.checkFormula(str(args[0], 'dbId'), str(args[1], 'expression'))
    default:
      throw new Error(`不允許的方法：${method}`)
  }
}
