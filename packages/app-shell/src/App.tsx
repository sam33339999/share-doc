import type { Host, WorkspaceInfo } from '@share-doc/host-api'
import { MarkdownEditor } from '@share-doc/editor'
import { useT } from '@share-doc/i18n'
import { useEffect, useState } from 'react'
import { HostProvider, useHost, useYDoc } from './host-context'

const LAST_WS_KEY = 'sd:last-workspace'

function useBootWorkspace() {
  const { host } = useHost()
  const t = useT()
  const [ws, setWs] = useState<WorkspaceInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void (async () => {
      try {
        let list = await host.listWorkspaces()
        if (list.length === 0) list = [await host.createWorkspace(t('workspace.default'))]
        const last = localStorage.getItem(LAST_WS_KEY)
        const pick = list.find((w) => w.id === last) ?? list[0]!
        await host.openWorkspace(pick.id)
        localStorage.setItem(LAST_WS_KEY, pick.id)
        setWs(pick)
      } catch (e) {
        setError(String(e))
      }
    })()
  }, [host, t])
  return { ws, error }
}

function NotePane({ docId }: { docId: string }) {
  const doc = useYDoc(docId)
  const t = useT()
  if (!doc) return <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
  return <MarkdownEditor key={docId} text={doc.getText('body')} className="h-full" autoFocus />
}

function Shell() {
  const { ws, error } = useBootWorkspace()
  const t = useT()
  if (error) return <div role="alert" className="p-8 text-destructive">{t('error.generic', { message: error })}</div>
  if (!ws) return <div className="p-8 text-muted-foreground">{t('app.loading')}</div>
  return (
    <div className="flex h-screen flex-col" data-region="app">
      <header className="flex h-10 items-center border-b px-4 text-sm" data-region="titlebar">
        <span className="font-medium" data-testid="workspace-name">{ws.name}</span>
      </header>
      <main className="min-h-0 flex-1 overflow-auto" data-region="main">
        <NotePane docId="welcome" />
      </main>
    </div>
  )
}

export function App({ host }: { host: Host }) {
  return (
    <HostProvider host={host}>
      <Shell />
    </HostProvider>
  )
}
