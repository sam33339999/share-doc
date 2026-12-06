import { beforeEach, describe, expect, it } from 'vitest'
import { canGoBack, canGoForward, goBack, goForward, initNavHistory, syncNavHistory, useNavHistory, writeHistory, type HistoryLike } from '../src/nav-history'

/** 假的 window.history：一串紀錄和目前的位置。 */
class FakeHistory implements HistoryLike {
  entries: { state: unknown; url: string }[] = [{ state: null, url: '#/ws' }]
  at = 0
  get state() {
    return this.entries[this.at]!.state
  }
  get url() {
    return this.entries[this.at]!.url
  }
  pushState(state: unknown, _unused: string, url?: string) {
    this.entries = [...this.entries.slice(0, this.at + 1), { state, url: url ?? this.url }]
    this.at++
  }
  replaceState(state: unknown, _unused: string, url?: string) {
    this.entries[this.at] = { state, url: url ?? this.url }
  }
  // 真的瀏覽器會發 popstate，App 收到後呼叫 syncNavHistory
  back() {
    if (this.at > 0) this.at--
    syncNavHistory(this)
  }
  forward() {
    if (this.at < this.entries.length - 1) this.at++
    syncNavHistory(this)
  }
  /** 手動改網址、location.hash = …：多一筆沒有 state 的紀錄。 */
  navigate(url: string) {
    this.pushState(null, '', url)
    syncNavHistory(this)
  }
}

const can = () => [canGoBack(useNavHistory.getState()), canGoForward(useNavHistory.getState())]

let h: FakeHistory
beforeEach(() => {
  h = new FakeHistory()
  initNavHistory(h)
  writeHistory(false, false, '#/ws/a', h) // 開啟時回到上次那頁：取代
})

describe('上一頁／下一頁', () => {
  it('剛開啟：兩邊都不能按', () => {
    expect(can()).toEqual([false, false])
    goBack(h)
    expect(h.url).toBe('#/ws/a')
  })

  it('點連結到另一頁後可以回來，回來後可以再過去', () => {
    writeHistory(true, false, '#/ws/b', h)
    expect(can()).toEqual([true, false])
    goBack(h)
    expect(h.url).toBe('#/ws/a')
    expect(can()).toEqual([false, true])
    goForward(h)
    expect(h.url).toBe('#/ws/b')
    expect(can()).toEqual([true, false])
  })

  it('回上一頁後開了別的頁面：原本的「下一頁」沒了', () => {
    writeHistory(true, false, '#/ws/b', h)
    writeHistory(true, false, '#/ws/c', h)
    goBack(h)
    goBack(h)
    expect(can()).toEqual([false, true])
    writeHistory(true, false, '#/ws/d', h)
    expect(can()).toEqual([true, false])
    goForward(h)
    expect(h.url).toBe('#/ws/d')
  })

  it('取代現在這筆（資料列從彈窗展開成整頁）不影響前後', () => {
    writeHistory(true, true, '#/ws/db/row', h)
    writeHistory(true, false, '#/ws/b', h)
    goBack(h)
    expect(h.state).toEqual({ i: 1, peek: true })
    writeHistory(false, false, '#/ws/db/row', h)
    expect(h.state).toEqual({ i: 1 })
    expect(can()).toEqual([true, true])
  })

  it('手動改網址、外部連結產生的那筆也算一頁', () => {
    writeHistory(true, false, '#/ws/b', h)
    h.navigate('#/ws/c')
    expect(h.state).toEqual({ i: 2 })
    expect(can()).toEqual([true, false])
    goBack(h)
    expect(h.url).toBe('#/ws/b')
    expect(can()).toEqual([true, true])
  })

  it('重新整理後接著原本的編號', () => {
    writeHistory(true, false, '#/ws/b', h)
    useNavHistory.setState({ index: 0, top: 0 })
    initNavHistory(h)
    expect(can()).toEqual([true, false])
  })
})
