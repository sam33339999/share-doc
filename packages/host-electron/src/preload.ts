// preload：renderer 只能透過這裡暴露的 sdBridge 跟 main 溝通，拿不到 Node 或 Electron 的 API。
import { contextBridge, ipcRenderer } from 'electron'

const CALL_CHANNEL = 'sd:call'
const UPDATE_CHANNEL = 'sd:update'

export interface SdBridge {
  call(method: string, ...args: unknown[]): Promise<unknown>
  onUpdate(cb: (docId: string, update: Uint8Array) => void): () => void
}

const bridge: SdBridge = {
  call: (method, ...args) => ipcRenderer.invoke(CALL_CHANNEL, method, ...args),
  onUpdate: (cb) => {
    const listener = (_e: unknown, docId: string, update: Uint8Array) => cb(docId, update)
    ipcRenderer.on(UPDATE_CHANNEL, listener)
    return () => ipcRenderer.removeListener(UPDATE_CHANNEL, listener)
  },
}

contextBridge.exposeInMainWorld('sdBridge', bridge)
