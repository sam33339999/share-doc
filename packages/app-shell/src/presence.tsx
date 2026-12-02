// 共編時顯示在別人畫面上的自己（名稱、顏色），以及每篇文件的 Awareness。
import { otherUsers, type PresenceUser } from '@share-doc/host-api'
import { useT } from '@share-doc/i18n'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'
import { create } from 'zustand'
import { useHost } from './host-context'

/** 亮色、暗色主題上都看得清楚的顏色（白字）。 */
export const PRESENCE_COLORS = ['#e11d48', '#ea580c', '#ca8a04', '#16a34a', '#0891b2', '#2563eb', '#7c3aed', '#db2777'] as const

const KEY = 'sd:presence'

interface Stored {
  /** 空字串：用預設名稱（「訪客 1234」，跟著介面語言）。 */
  name: string
  color: string
  /** 預設名稱的編號，第一次使用時產生。 */
  tag: string
}

function load(): Stored {
  let s: Partial<Stored> = {}
  try {
    s = JSON.parse((typeof localStorage !== 'undefined' && localStorage.getItem(KEY)) || '{}') as Partial<Stored>
  } catch {
    /* 壞掉的設定：重新產生 */
  }
  const out: Stored = {
    name: typeof s.name === 'string' ? s.name : '',
    color: typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color) ? s.color : PRESENCE_COLORS[Math.floor(Math.random() * PRESENCE_COLORS.length)]!,
    tag: typeof s.tag === 'string' && /^\d{4}$/.test(s.tag) ? s.tag : String(Math.floor(1000 + Math.random() * 9000)),
  }
  if (typeof localStorage !== 'undefined') localStorage.setItem(KEY, JSON.stringify(out))
  return out
}

export const usePresenceSettings = create<Stored & { setName(name: string): void; setColor(color: string): void }>((set, get) => {
  const save = (patch: Partial<Stored>) => {
    const { name, color, tag } = { ...get(), ...patch }
    localStorage.setItem(KEY, JSON.stringify({ name, color, tag }))
    set(patch)
  }
  return {
    ...load(),
    setName: (name) => save({ name: name.slice(0, 40) }),
    setColor: (color) => save({ color }),
  }
})

/** 目前工作區同步的那台 Relay 上的帳號（沒同步、沒登入時是 null）。登入、開始同步時同步狀態會變，跟著更新。 */
export function useRelayAccount(): { id: string; name: string } | null {
  const { host } = useHost()
  const [account, setAccount] = useState<{ id: string; name: string } | null>(null)
  useEffect(() => {
    let seq = 0
    return host.onSyncStatus(() => {
      const mine = ++seq
      void (async () => {
        const c = await host.getSyncConfig()
        const u = c ? await host.relayAccount(c.url) : null
        if (mine !== seq) return
        setAccount((prev) => (u ? (prev?.id === u.id && prev.name === u.name ? prev : { id: u.id, name: u.name }) : null))
      })().catch(() => {})
    })
  }, [host])
  return account
}

/** 帳號名稱（沒同步、沒登入時是空字串）。 */
function useAccountName(): string {
  return useRelayAccount()?.name ?? ''
}

/** 實際送出去的名稱：自己設定的 → Relay 帳號的名稱 → 「訪客 1234」。 */
export function usePresenceName() {
  const t = useT()
  const { name, tag } = usePresenceSettings()
  const account = useAccountName()
  return name.trim() || account || t('presence.guest', { tag })
}

/** 把名稱、顏色的設定套用到 Presence（放在 App 最上層一次）。 */
export function usePresenceUserSync() {
  const { presence } = useHost()
  const name = usePresenceName()
  const color = usePresenceSettings((s) => s.color)
  useEffect(() => {
    const user: PresenceUser = { name, color, colorLight: `${color}33` }
    presence.setUser(user)
  }, [presence, name, color])
}

/** 某篇文件的 Awareness；元件卸載時自動 release。doc 還沒載入時是 null。 */
export function useAwareness(docId: string, doc: Y.Doc | null): Awareness | null {
  const { presence } = useHost()
  const [awareness, setAwareness] = useState<Awareness | null>(null)
  useEffect(() => {
    if (!doc) return
    setAwareness(presence.acquire(docId, doc))
    return () => {
      setAwareness(null)
      presence.release(docId, doc)
    }
  }, [presence, docId, doc])
  return awareness
}

function useOthers(awareness: Awareness | null): ReturnType<typeof otherUsers> {
  const subscribe = useCallback(
    (cb: () => void) => {
      awareness?.on('change', cb)
      return () => awareness?.off('change', cb)
    },
    [awareness],
  )
  // getStates() 是同一個 Map（內容會變），所以快照用序列化後的字串
  const key = useSyncExternalStore(subscribe, () => JSON.stringify(awareness ? otherUsers(awareness) : []))
  return useMemo(() => JSON.parse(key) as ReturnType<typeof otherUsers>, [key])
}

/** 標題列右邊：同一篇文件裡的其他人（滑過去看名字）。 */
export function PresenceAvatars({ awareness }: { awareness: Awareness | null }) {
  const t = useT()
  const others = useOthers(awareness)
  if (others.length === 0) return null
  const shown = others.slice(0, 5)
  return (
    <div className="flex items-center -space-x-1.5" role="list" aria-label={t('presence.here')} data-region="presence" data-testid="presence-avatars">
      {shown.map(({ clientId, user }) => (
        <span
          key={clientId}
          role="listitem"
          title={user.name}
          aria-label={user.name}
          className="flex size-6 items-center justify-center rounded-full text-[11px] font-medium text-white ring-2 ring-background select-none"
          style={{ backgroundColor: user.color }}
          data-testid="presence-user"
        >
          {initial(user.name)}
        </span>
      ))}
      {others.length > shown.length && (
        <span className="flex size-6 items-center justify-center rounded-full bg-muted text-[10px] text-muted-foreground ring-2 ring-background">
          +{others.length - shown.length}
        </span>
      )}
    </div>
  )
}

/** 名稱的第一個字（中文取第一個字，英文取大寫字母）。 */
export function initial(name: string) {
  const ch = [...name.trim()][0] ?? '?'
  return ch.toUpperCase()
}
