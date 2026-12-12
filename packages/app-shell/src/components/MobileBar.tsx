import { useT } from '@share-doc/i18n'
import { Button } from '@share-doc/ui-kit/components/button'
import { ArrowLeft, FilePlus, ListTodo, Menu, Search } from 'lucide-react'
import type { ReactNode } from 'react'
import { useMobileNav } from '../mobile'
import { canGoBack, goBack, useNavHistory } from '../nav-history'
import { useNav } from '../stores'
import { TASKS_PAGE } from '../tasks'
import { NotificationsButton } from './Notifications'
import { useReadOnly } from './SyncPanel'
import { useCreateNode } from './TreeView'

function BarButton({ label, onClick, children, testId, disabled }: { label: string; onClick: () => void; children: ReactNode; testId: string; disabled?: boolean }) {
  return (
    <Button variant="ghost" size="icon-lg" aria-label={label} title={label} onClick={onClick} data-testid={testId} disabled={disabled}>
      {children}
    </Button>
  )
}

/**
 * 手機版面頁面頂端的那一列：打開側欄（抽屜）、上一頁、找頁面、我的任務、通知、新增筆記。
 * 最常用的幾件事（看、快速記一筆、勾任務、看通知）不用先打開抽屜。
 */
export function MobileBar() {
  const t = useT()
  const setDrawerOpen = useMobileNav((s) => s.setDrawerOpen)
  const drawerOpen = useMobileNav((s) => s.drawerOpen)
  const back = useNavHistory(canGoBack)
  const setSwitcherOpen = useNav((s) => s.setSwitcherOpen)
  const openPage = useNav((s) => s.open)
  const readOnly = useReadOnly()
  const create = useCreateNode()
  return (
    <div className="sd-mobile-bar flex shrink-0 items-center gap-0.5 border-b bg-background px-1.5" data-region="mobile-bar" data-testid="mobile-bar">
      <BarButton label={t('mobile.menu')} onClick={() => setDrawerOpen(!drawerOpen)} testId="mobile-menu">
        <Menu className="size-5" />
      </BarButton>
      <BarButton label={t('sidebar.back')} onClick={() => goBack()} disabled={!back} testId="mobile-back">
        <ArrowLeft className="size-5" />
      </BarButton>
      <div className="flex-1" />
      <BarButton label={t('switcher.title')} onClick={() => setSwitcherOpen(true)} testId="mobile-switcher">
        <Search className="size-5" />
      </BarButton>
      <BarButton label={t('tasks.title')} onClick={() => openPage(TASKS_PAGE)} testId="mobile-tasks">
        <ListTodo className="size-5" />
      </BarButton>
      <NotificationsButton side="bottom" large />
      {!readOnly && (
        <BarButton label={t('tree.newNote')} onClick={() => create('note')} testId="mobile-new-note">
          <FilePlus className="size-5" />
        </BarButton>
      )}
    </div>
  )
}
