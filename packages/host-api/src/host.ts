import type { Blob, BlobRef, Platform, WorkspaceInfo } from './types'

/**
 * UI 與平台之間唯一的介面。UI 套件只能依賴這個介面，
 * 不能直接 import Electron、wasm 或 Capacitor。
 *
 * 實作：host-electron（preload + napi）、host-wasm（wasm + IndexedDB）。
 */
export interface Host {
  readonly platform: Platform

  // ── Workspace ──
  listWorkspaces(): Promise<WorkspaceInfo[]>
  createWorkspace(name: string): Promise<WorkspaceInfo>
  renameWorkspace(id: string, name: string): Promise<void>
  /** 打開某個 workspace；之後的文件操作都作用在它上面。 */
  openWorkspace(id: string): Promise<void>

  // ── 文件（CRDT） ──
  /** 文件的完整狀態（Yjs update v1）。不存在的文件回傳空狀態。 */
  openDoc(docId: string): Promise<Uint8Array>
  /** 把 UI 產生的 update 交給正本（Rust）。 */
  pushUpdate(docId: string, update: Uint8Array): Promise<void>
  /** 訂閱來自其他來源（之後的同步、匯入）的 update。 */
  onUpdate(docId: string, cb: (update: Uint8Array) => void): () => void

  // ── Blob ──
  putBlob(data: Uint8Array, mime: string): Promise<BlobRef>
  getBlob(id: string): Promise<Blob | null>
}
