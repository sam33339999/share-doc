// renderer 端的 Host 實作：所有呼叫都經過 preload 的 sdBridge。
import type {
  AiConnectionInfo, AiResponse, Backlink, OpenTask, Blob, BlobGcReport, BlobRef, BlobStatus, E2eeAccountStatus, ExportedFile, FormulaCheck, GifInfo, GifThumbsMeta, GitHubConfig, GitHubPushResult, Host, ImportReport,
  RelayResult, RelaySharedNode, RelayUser, SearchHit, SyncConfig, SyncStatus, Version, VersionMeta, ViewResult, WorkspaceInfo,
} from '@share-doc/host-api'

interface SdBridge {
  call(method: string, ...args: unknown[]): Promise<unknown>
  onUpdate(cb: (docId: string, update: Uint8Array) => void): () => void
  onSyncStatus?(cb: (status: SyncStatus) => void): () => void
  onAwareness?(cb: (payload: Uint8Array) => void): () => void
  onNavigate?(cb: (hash: string) => void): () => void
}

export function createElectronHost(bridge: SdBridge = (globalThis as unknown as { sdBridge: SdBridge }).sdBridge): Host {
  if (!bridge) throw new Error('找不到 sdBridge：preload 沒有載入？')
  const call = <T>(m: string, ...a: unknown[]) => bridge.call(m, ...a) as Promise<T>
  const subs = new Map<string, Set<(u: Uint8Array) => void>>()
  bridge.onUpdate((docId, update) => subs.get(docId)?.forEach((cb) => cb(update)))

  return {
    platform: 'desktop',
    openWindow: (hash) => call<void>('openWindow', hash),
    onNavigate: bridge.onNavigate ? (cb) => bridge.onNavigate!(cb) : undefined,
    listWorkspaces: () => call<WorkspaceInfo[]>('listWorkspaces'),
    createWorkspace: (name) => call<WorkspaceInfo>('createWorkspace', name),
    renameWorkspace: (id, name) => call<void>('renameWorkspace', id, name),
    openWorkspace: (id) => call<void>('openWorkspace', id),
    openDoc: (docId) => call<Uint8Array>('openDoc', docId),
    pushUpdate: (docId, update) => call<void>('pushUpdate', docId, update),
    onUpdate: (docId, cb) => {
      let set = subs.get(docId)
      if (!set) subs.set(docId, (set = new Set()))
      set.add(cb)
      return () => set.delete(cb)
    },
    putBlob: (data, mime) => call<BlobRef>('putBlob', data, mime),
    getBlob: (id) => call<Blob | null>('getBlob', id),
    blobStatus: (ids) => call<Record<string, BlobStatus>>('blobStatus', ids),
    collectUnusedBlobs: (opts) => call<BlobGcReport>('collectUnusedBlobs', opts),
    queryView: (dbId, viewId) => call<ViewResult>('queryView', dbId, viewId),
    checkFormula: (dbId, expression) => call<FormulaCheck>('checkFormula', dbId, expression),
    gifInfo: (blobId) => call<GifInfo>('gifInfo', blobId),
    gifFrame: (blobId, index) => call<Uint8Array>('gifFrame', blobId, index),
    gifThumbnails: (blobId, max, height) => call<{ meta: GifThumbsMeta; data: Uint8Array }>('gifThumbnails', blobId, max, height),
    search: (query, limit) => call<SearchHit[]>('search', query, limit),
    backlinks: (title) => call<Backlink[]>('backlinks', title),
    openTasks: (limit) => call<OpenTask[]>('openTasks', limit),
    listVersions: (docId) => call<VersionMeta[]>('listVersions', docId),
    getVersion: (id) => call<Version | null>('getVersion', id),
    saveVersion: (docId, kind, name) => call<VersionMeta | null>('saveVersion', docId, kind, name ?? null),
    renameVersion: (id, name) => call<void>('renameVersion', id, name),
    deleteVersion: (id) => call<void>('deleteVersion', id),
    getGitHubConfig: () => call<GitHubConfig | null>('getGitHubConfig'),
    setGitHubConfig: (s) => call<void>('setGitHubConfig', s),
    pushToGitHub: () => call<GitHubPushResult>('pushToGitHub'),
    importFromGitHub: (input) => call<{ workspace: WorkspaceInfo; report: ImportReport }>('importFromGitHub', input),
    getMirror: () => call<string | null>('getMirror'),
    setMirror: (enable) => call<string | null>('setMirror', enable),
    getSyncConfig: () => call<SyncConfig | null>('getSyncConfig'),
    setSyncConfig: (config) => call<void>('setSyncConfig', config),
    onSyncStatus(cb) {
      let alive = true
      void call<SyncStatus>('getSyncStatus').then((s) => alive && cb(s))
      const off = bridge.onSyncStatus?.((s) => cb(s))
      return () => {
        alive = false
        off?.()
      }
    },
    sendAwareness(payload) {
      // 不等結果：游標跟不上也沒關係，下一次移動會再送
      call<void>('sendAwareness', payload).catch((e) => console.warn('[sync] awareness 送出失敗', e))
    },
    onAwareness: (cb) => bridge.onAwareness?.((p) => cb(p)) ?? (() => {}),
    relayAccount: (url) => call<RelayUser | null>('relayAccount', url),
    relayLogin: (url, email, password) => call<RelayResult<RelayUser>>('relayLogin', url, email, password),
    relayRegister: (url, input) => call<RelayResult<RelayUser>>('relayRegister', url, input),
    relayLogout: (url) => call<void>('relayLogout', url),
    relayCall: <T>(url: string, method: string, path: string, body?: unknown) => call<RelayResult<T>>('relayCall', url, method, path, body),
    e2eeStatus: (url) => call<RelayResult<E2eeAccountStatus>>('e2eeStatus', url),
    deleteWorkspace: (id) => call<void>('deleteWorkspace', id),
    relayMagicLink: (url, email) => call<RelayResult<string>>('relayMagicLink', url, email),
    relayMagicPoll: (url, id) => call<RelayResult<RelayUser | null>>('relayMagicPoll', url, id),
    relayBackup: () => call<RelayResult<{ fileName: string; data: Uint8Array }>>('relayBackup'),
    relayMove: (url, room) => call<RelayResult<{ room: string; skipped: string[] }>>('relayMove', url, room),
    e2eeRequestDevice: (url) => call<RelayResult<{ id: string; code: string }>>('e2eeRequestDevice', url),
    e2eeCheckDevice: (url, id) => call<RelayResult<boolean>>('e2eeCheckDevice', url, id),
    e2eeDeviceRequests: (url) => call<RelayResult<{ id: string; code: string; created: number }[]>>('e2eeDeviceRequests', url),
    e2eeApproveDevice: (url, id) => call<RelayResult<null>>('e2eeApproveDevice', url, id),
    e2eeRejectDevice: (url, id) => call<RelayResult<null>>('e2eeRejectDevice', url, id),
    e2eeLinkKey: (docId) => call<RelayResult<string>>('e2eeLinkKey', docId),
    e2eeAddLink: (url, room, code, key) => call<void>('e2eeAddLink', url, room, code, key),
    leaveWorkspace: () => call<RelayResult<null>>('leaveWorkspace'),
    relaySharedNodes: () => call<RelayResult<RelaySharedNode[]>>('relaySharedNodes'),
    e2eeSetup: (url) => call<RelayResult<{ recoveryCode: string; fingerprint: string }>>('e2eeSetup', url),
    e2eeRestore: (url, code) => call<RelayResult<null>>('e2eeRestore', url, code),
    e2eeEnable: () => call<RelayResult<null>>('e2eeEnable'),
    e2eeTokenKey: (url, tokenId) => call<RelayResult<string>>('e2eeTokenKey', url, tokenId),
    aiConnection: (slot) => call<AiConnectionInfo | null>('aiConnection', slot),
    aiSaveConnection: (slot, baseUrl, key) => call<AiConnectionInfo>('aiSaveConnection', slot, baseUrl, key),
    aiForget: (slot) => call<void>('aiForget', slot),
    aiRequest: (req) => call<AiResponse>('aiRequest', req),
    exportFiles: () => call<ExportedFile[]>('exportFiles'),
    exportWorkspace: () => call<{ location: string; files: number } | null>('exportWorkspace'),
    importWorkspace: (input) => call<{ workspace: WorkspaceInfo; report: ImportReport } | null>('importWorkspace', input),
  }
}
