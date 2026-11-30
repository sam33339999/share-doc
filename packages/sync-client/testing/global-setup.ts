// vitest globalSetup：啟動一個 relay，把位址提供給測試（inject('relayUrl')）。
import type { TestProject } from 'vitest/node'
import { removeRelayData, startRelay } from './relay'

declare module 'vitest' {
  export interface ProvidedContext {
    relayUrl: string
  }
}

export default async function setup(project: TestProject) {
  const relay = await startRelay()
  project.provide('relayUrl', relay.url)
  return async () => {
    await relay.stop()
    removeRelayData(relay.data)
  }
}
