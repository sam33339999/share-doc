// globalSetup（packages/sync-client/testing/global-setup.ts）提供的值
import 'vitest'

declare module 'vitest' {
  export interface ProvidedContext {
    relayUrl: string
  }
}
