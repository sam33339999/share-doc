// pele 語料測試：每種圖表都要能渲染；SVG 存成快照檔，升級 pele 時一看就知道哪裡變了。
import { beforeAll, describe, expect, it } from 'vitest'
import { createPeleRenderer, loadDiagramEngine } from '../src/diagram'

// pele 是延遲載入的；這裡的測試要同步拿到 SVG，先載好。
beforeAll(() => loadDiagramEngine())

const corpus: Record<string, string> = {
  flowchart: 'flowchart LR\n  A[開始] --> B{判斷}\n  B -->|是| C[結束]\n  B -->|否| A',
  sequence: 'sequenceDiagram\n  participant 使用者\n  participant 伺服器\n  使用者->>伺服器: 登入\n  伺服器-->>使用者: OK',
  class: 'classDiagram\n  class Note {\n    +String title\n    +save()\n  }\n  Note <|-- Page',
  state: 'stateDiagram-v2\n  [*] --> 草稿\n  草稿 --> 發布\n  發布 --> [*]',
  er: 'erDiagram\n  NOTE ||--o{ TAG : has\n  NOTE {\n    string id\n    string title\n  }',
  gantt: 'gantt\n  title 計畫\n  dateFormat YYYY-MM-DD\n  todayMarker off\n  section M1\n  編輯器 :a1, 2026-12-01, 5d\n  檔案樹 :after a1, 3d',
  pie: 'pie title 分布\n  "筆記" : 40\n  "資料庫" : 25\n  "圖片" : 35',
  mindmap: 'mindmap\n  root((share-doc))\n    編輯器\n    Database\n    GIF',
  timeline: 'timeline\n  title 里程碑\n  2026-11 : M0\n  2026-12 : M1 : M2',
}

const renderer = createPeleRenderer()
// SVG 的座標取決於系統字型量出來的文字寬度，各平台不同；快照只在 Linux（CI 的主要平台）比對。
const snapshotPlatform = /Linux/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent)

describe('pele 語料', () => {
  for (const [name, src] of Object.entries(corpus)) {
    it(`${name} 可以渲染`, async () => {
      const r = renderer.render(src)
      if (!r.ok) throw new Error(`${name} 渲染失敗：${r.message}`)
      expect(r.svg.startsWith('<svg')).toBe(true)
      expect(r.width).toBeGreaterThan(0)
      if (snapshotPlatform) await expect(r.svg).toMatchFileSnapshot(`./__snapshots__/pele/${name}.svg`)
    })
  }
})

describe('pele 錯誤處理', () => {
  it.each([
    ['語法錯誤', 'flowchart LR\n  A -->'],
    ['打字打到一半', 'sequenceDiagram\n  A->>'],
    ['空白', ''],
    ['不支援的類型', 'not a diagram'],
  ])('%s 回傳錯誤而不是丟出例外', (_, src) => {
    const r = renderer.render(src)
    expect(r.ok).toBe(false)
  })

  it('語法錯誤帶有行號', () => {
    const r = renderer.render('flowchart LR\n  A -->')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.line).toBe(2)
  })
})

describe('pele 安全', () => {
  const xss = [
    'flowchart LR\n  A["<img src=x onerror=alert(1)>"] --> B',
    'flowchart LR\n  A --> B\n  click A "javascript:alert(1)"',
    'flowchart LR\n  A["<script>alert(1)</script>"] --> B',
    'flowchart LR\n  A --> B\n  style A fill:url(javascript:alert(1))',
  ]
  it.each(xss)('過濾危險內容：%s', (src) => {
    const r = renderer.render(src)
    if (!r.ok) return // 直接拒絕也算安全
    expect(r.svg).not.toMatch(/<script|onerror|javascript:/i)
  })

  it('超大輸入會被限制', () => {
    const big = 'flowchart LR\n' + Array.from({ length: 20000 }, (_, i) => `  N${i} --> N${i + 1}`).join('\n')
    expect(renderer.render(big).ok).toBe(false)
  })
})

describe('pele 效能', () => {
  it('常見大小的圖表，單次渲染 < 16ms（中位數）', () => {
    const src = corpus.flowchart!
    const fresh = () => createPeleRenderer(0) // 不用快取
    fresh().render(src) // 暖機
    const times: number[] = []
    for (let i = 0; i < 15; i++) {
      const r = fresh()
      const t = performance.now()
      r.render(src)
      times.push(performance.now() - t)
    }
    times.sort((a, b) => a - b)
    expect(times[7]).toBeLessThan(16)
  })

  it('同樣的原始碼走快取', () => {
    const r = createPeleRenderer()
    const a = r.render(corpus.pie!)
    expect(r.render(corpus.pie!)).toBe(a)
  })
})
