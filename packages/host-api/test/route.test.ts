import { describe, expect, it } from 'vitest'
import { appLinkToHash, formatRoute, parseRoute } from '../src/route'

const ws = '0b6f6c3e-7a59-4d0e-9a51-2a3f4c5d6e7f'

describe('網址路由', () => {
  it('來回轉換', () => {
    for (const r of [
      { workspace: ws, doc: null, row: null },
      { workspace: ws, doc: 'n_1', row: null },
      { workspace: ws, doc: 'db1', row: 'r:2' },
    ]) {
      expect(parseRoute(formatRoute(r))).toEqual(r)
    }
    expect(formatRoute({ workspace: ws, doc: 'db1', row: 'r1' })).toBe(`#/${ws}/db1/r1`)
    expect(formatRoute({ workspace: ws, doc: null, row: 'r1' })).toBe(`#/${ws}`)
  })

  it('不是路由的 hash', () => {
    for (const h of ['', '#', '#/', '#k=abc', 'x/y', `#/${ws}/a/b/c`, '#/a b', `#/${ws}/%E0%A4%A`, `#/${ws}/<script>`]) {
      expect(parseRoute(h)).toBeNull()
    }
    expect(parseRoute(`#/${ws}/`)).toEqual({ workspace: ws, doc: null, row: null })
  })

  it('外部連結 share-doc://open/…', () => {
    expect(appLinkToHash(`share-doc://open/${ws}/n1`)).toBe(`#/${ws}/n1`)
    expect(appLinkToHash(`share-doc://open/${ws}/db/r1?x=1`)).toBe(`#/${ws}/db/r1`)
    expect(appLinkToHash('share-doc://evil/../x')).toBeNull()
    expect(appLinkToHash('https://example.com')).toBeNull()
    expect(appLinkToHash('share-doc://open/')).toBeNull()
  })
})
