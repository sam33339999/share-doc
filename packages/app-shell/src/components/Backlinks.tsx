import type { Backlink } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { findByTitle, isRowLinkTarget, rowLinkPath, type TreeNode } from '@share-doc/model'
import { cn } from '@share-doc/ui-kit/lib/utils'
import { ChevronDown, ChevronRight, FileText, Rows3 } from 'lucide-react'
import { Fragment, useEffect, useState } from 'react'
import { useHost } from '../host-context'
import { useDbRows } from '../links'
import { useNav } from '../stores'
import { useWorkspace } from '../workspace-context'

const COLLAPSED_KEY = 'sd:backlinks-collapsed'

/** 把行裡的 [[...]] 標出來。 */
function LinkLine({ text }: { text: string }) {
  const parts = text.split(/(\[\[[^[\]\n]+\]\])/g)
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('[[') && p.endsWith(']]') ? (
          <span key={i} className="font-medium text-foreground">
            {p}
          </span>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  )
}

/**
 * 筆記、資料庫底部的「連結到這篇」。
 * 在 Rust 端用標題找出正文裡有 [[標題]] 的筆記和資料列；
 * 同名的有好幾篇時，只有 [[標題]] 實際會連到的那篇（最早建立的）才列出。
 */
export function Backlinks({ node, className }: { node: TreeNode; className?: string }) {
  const { tree } = useWorkspace()
  const title = node.title.trim()
  const resolved = title ? findByTitle(tree, title) : undefined
  return <BacklinksSection linkPath={title} selfId={node.id} isTarget={resolved?.id === node.id} shadowed={!!resolved} className={className} />
}

/** 資料列頁面底部：連到 [[資料庫/列]] 的筆記和資料列。 */
export function RowBacklinks({ dbId, rowId }: { dbId: string; rowId: string }) {
  const { tree } = useWorkspace()
  const rows = useDbRows(dbId)
  const db = tree.get(dbId)
  const row = rows?.find((r) => r.id === rowId)
  if (!db || !row || !rows || !db.title.trim() || !row.title.trim()) return null
  const isTarget = isRowLinkTarget(tree, dbId, rows, rowId)
  return <BacklinksSection linkPath={rowLinkPath(db.title, row.title)} selfId={rowId} isTarget={isTarget} shadowed={!isTarget} className="mx-0 mt-6 mb-6 max-w-none px-6" />
}

function BacklinksSection({ linkPath, selfId, isTarget, shadowed, className }: {
  /** 連到這裡的 [[路徑]]。 */
  linkPath: string
  selfId: string
  /** 連結實際會指到這裡；不是的話（被同名的蓋掉）不列出。 */
  isTarget: boolean
  shadowed: boolean
  className?: string
}) {
  const t = useT()
  const { host, registry } = useHost()
  const { tree } = useWorkspace()
  const { open, openRow } = useNav()
  const [links, setLinks] = useState<Backlink[] | null>(null)
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === '1')
  const [focusTick, setFocusTick] = useState(0)
  const title = linkPath

  // 從其他視窗或之後的同步回來時重新整理
  useEffect(() => {
    const onFocus = () => setFocusTick((n) => n + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  useEffect(() => {
    if (!isTarget) {
      setLinks([])
      return
    }
    let alive = true
    const timer = setTimeout(async () => {
      await registry.flush()
      const r = await host.backlinks(title).catch(() => [])
      if (alive) setLinks(r.filter((b) => b.id !== selfId))
    }, 150)
    return () => {
      alive = false
      clearTimeout(timer)
    }
    // tree 改變（改名、移到垃圾桶、新增筆記）時重查
  }, [host, registry, title, selfId, isTarget, tree, focusTick])

  const toggle = () => {
    setCollapsed((c) => {
      localStorage.setItem(COLLAPSED_KEY, c ? '0' : '1')
      return !c
    })
  }
  if (!title || links === null) return null
  const Chevron = collapsed ? ChevronRight : ChevronDown

  return (
    <section className={cn('mx-auto mt-10 mb-16 max-w-[820px] px-8 max-md:px-4', className)} data-region="backlinks" data-testid="backlinks">
      <div className="border-t pt-4">
        <button
          type="button"
          className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
          onClick={toggle}
          aria-expanded={!collapsed}
          data-testid="backlinks-toggle"
        >
          <Chevron className="size-4" />
          {t('backlinks.title')}
          <span className="ml-1 rounded bg-muted px-1.5 text-xs tabular-nums" data-testid="backlinks-count">
            {links.length}
          </span>
        </button>
        {!collapsed && (
          <div className="mt-2">
            {!isTarget && shadowed ? (
              <p className="py-2 text-sm text-muted-foreground" data-testid="backlinks-shadowed">
                {t('backlinks.shadowed', { title })}
              </p>
            ) : links.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">{t('backlinks.empty', { title })}</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {links.map((b) => {
                  const Icon = b.kind === 'row' ? Rows3 : FileText
                  const db = b.dbId ? tree.get(b.dbId) : undefined
                  return (
                    <li key={b.id}>
                      <button
                        type="button"
                        className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-muted"
                        onClick={() => (b.kind === 'row' && b.dbId ? openRow(b.dbId, b.id) : open(b.id))}
                        data-testid="backlink-item"
                      >
                        <span className="flex items-center gap-2 text-sm font-medium">
                          <Icon className="size-4 text-muted-foreground" />
                          {b.title || t('note.titlePlaceholder')}
                          {db && <span className="text-xs font-normal text-muted-foreground">{db.title}</span>}
                        </span>
                        {b.lines.map((l, i) => (
                          <span key={i} className="line-clamp-2 pl-6 text-xs text-muted-foreground">
                            <LinkLine text={l} />
                          </span>
                        ))}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
