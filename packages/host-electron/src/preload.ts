// preload：renderer 只能透過這裡暴露的 sdBridge 跟 main 溝通，拿不到 Node 或 Electron 的 API。
import { contextBridge, ipcRenderer } from 'electron'

const CALL_CHANNEL = 'sd:call'
const UPDATE_CHANNEL = 'sd:update'
const SYNC_STATUS_CHANNEL = 'sd:sync-status'
const AWARENESS_CHANNEL = 'sd:awareness'
const NAVIGATE_CHANNEL = 'sd:navigate'

export interface SdBridge {
  call(method: string, ...args: unknown[]): Promise<unknown>
  onUpdate(cb: (docId: string, update: Uint8Array) => void): () => void
  onSyncStatus(cb: (status: { state: string; message?: string }) => void): () => void
  onAwareness(cb: (payload: Uint8Array) => void): () => void
  onNavigate(cb: (hash: string) => void): () => void
}

const bridge: SdBridge = {
  call: (method, ...args) => ipcRenderer.invoke(CALL_CHANNEL, method, ...args),
  onUpdate: (cb) => {
    const listener = (_e: unknown, docId: string, update: Uint8Array) => cb(docId, update)
    ipcRenderer.on(UPDATE_CHANNEL, listener)
    return () => ipcRenderer.removeListener(UPDATE_CHANNEL, listener)
  },
  onSyncStatus: (cb) => {
    const listener = (_e: unknown, status: { state: string; message?: string }) => cb(status)
    ipcRenderer.on(SYNC_STATUS_CHANNEL, listener)
    return () => ipcRenderer.removeListener(SYNC_STATUS_CHANNEL, listener)
  },
  onAwareness: (cb) => {
    const listener = (_e: unknown, payload: Uint8Array) => cb(payload)
    ipcRenderer.on(AWARENESS_CHANNEL, listener)
    return () => ipcRenderer.removeListener(AWARENESS_CHANNEL, listener)
  },
  onNavigate: (cb) => {
    const listener = (_e: unknown, hash: string) => cb(hash)
    ipcRenderer.on(NAVIGATE_CHANNEL, listener)
    return () => ipcRenderer.removeListener(NAVIGATE_CHANNEL, listener)
  },
}

contextBridge.exposeInMainWorld('sdBridge', bridge)
