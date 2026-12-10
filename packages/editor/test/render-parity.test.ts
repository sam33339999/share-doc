// 混合模式和預覽模式要支援一樣的語法：`/` 選單的每個指令（= 目前支援的每種語法）在兩邊都要渲染出來。
// 分割模式右邊和預覽模式是同一個 MarkdownPreview（renderMarkdown），所以預覽這欄也涵蓋分割模式。
//
// 型別是 Record<SlashCommandId, …>：`/` 選單加了新語法卻沒寫這裡，typecheck 就會失敗。
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadDiagramEngine } from '../src/diagram'
import { livePreview, setPreviewFocus } from '../src/live-preview'
import { renderMarkdown } from '../src/render'
import { SLASH_COMMANDS, type SlashCommandId } from '../src/slash-commands'
import { editorTheme } from '../src/theme'

beforeAll(() => loadDiagramEngine())

/** 渲染出來應該找得到的元素（CSS selector）。 */
type Selector = string
/** 找得到 selector，而且畫面上的文字是 text（例如程式碼區塊的 ``` 圍欄要藏起來）。 */
type Shows = { selector: string; text: string }
/** 原樣顯示就是渲染結果（例如有序清單的數字），不用另外渲染。 */
type AsIs = { asIs: string }
/** 已知差異：還沒做到。測試會確認它「真的還沒做到」，做好之後測試失敗，提醒把這裡改成 selector。 */
type Gap = { gap: string }

const RENDERS: Record<SlashCommandId, { md: string; hybrid: Selector | Shows | AsIs | Gap; preview: Selector }> = {
  h1: { md: '# 標題一', hybrid: '.cm-sd-h1', preview: 'h1' },
  h2: { md: '## 標題二', hybrid: '.cm-sd-h2', preview: 'h2' },
  h3: { md: '### 標題三', hybrid: '.cm-sd-h3', preview: 'h3' },
  bullet: { md: '- 項目', hybrid: '.cm-sd-bullet', preview: 'ul > li' },
  numbered: { md: '1. 項目', hybrid: { asIs: '數字本身就是編號' }, preview: 'ol > li' },
  todo: { md: '- [ ] 待辦', hybrid: 'input[type=checkbox]', preview: 'input[type=checkbox]' },
  quote: { md: '> 引用', hybrid: '.cm-sd-quote', preview: 'blockquote' },
  code: { md: '```js\nlet a = 1\n```', hybrid: { selector: '.cm-sd-codeblock', text: 'let a = 1' }, preview: 'pre > code.language-js' },
  mermaid: { md: '```mermaid\nflowchart LR\n  A --> B\n```', hybrid: '.cm-sd-mermaid svg', preview: '.sd-mermaid svg' },
  table: { md: '| a | b |\n| --- | --- |\n| 1 | 2 |', hybrid: '.cm-sd-table table td', preview: 'table td' },
  lineBreak: { md: '一<br>二', hybrid: { selector: '.cm-sd-br br', text: '一二' }, preview: 'p br' },
  divider: { md: '段落\n\n---', hybrid: '.cm-sd-hr', preview: 'hr' },
  embed: {
    md: '![[示範頁|200]]',
    hybrid: '.cm-sd-embed[data-embed="示範頁"] > .sd-embed-content[style*="height: 200px"]',
    preview: '.sd-embed[data-embed="示範頁"] > .sd-embed-content[style*="height: 200px"]',
  },
  flashcard: { md: '首都 :: 台北', hybrid: { selector: '.cm-sd-card-sep', text: '首都 :: 台北' }, preview: '.sd-card-sep' },
  left: { md: ':::left\n靠左\n:::', hybrid: '.sd-align-left', preview: '.sd-align-left' },
  center: { md: ':::center\n置中\n:::', hybrid: '.sd-align-center', preview: '.sd-align-center' },
  right: { md: ':::right\n靠右\n:::', hybrid: '.sd-align-right', preview: '.sd-align-right' },
  row: { md: ':::row\n左\n|||\n右\n:::', hybrid: '.sd-row .sd-col ~ .sd-col', preview: '.sd-row .sd-col ~ .sd-col' },
  group: { md: ':::block\n區塊\n:::', hybrid: '.sd-block', preview: '.sd-block' },
  wikilink: { md: '[[首頁]]', hybrid: '[data-wikilink="首頁"]', preview: '[data-wikilink="首頁"]' },
  rowlink: { md: '[[任務/寫報告]]', hybrid: '[data-wikilink="任務/寫報告"]', preview: '[data-wikilink="任務/寫報告"]' },
  giftime: { md: '[[示範#t=2.5]]', hybrid: '[data-wikilink="示範#t=2.5"]', preview: '[data-wikilink="示範#t=2.5"]' },
  image: {
    md: '![圖|120](data:image/png;base64,iVBORw0KGgo=)',
    hybrid: '.cm-sd-image img[alt="圖"][style*="width: 120px"]',
    preview: '.sd-media[data-alt="圖"][data-width="120"]',
  },
  link: { md: '[官網](https://example.com)', hybrid: '[data-href="https://example.com"]', preview: 'a[href="https://example.com"]' },
  bold: { md: '**粗**', hybrid: '.cm-sd-strong', preview: 'strong' },
  italic: { md: '*斜*', hybrid: '.cm-sd-em', preview: 'em' },
  strike: { md: '~~刪~~', hybrid: '.cm-sd-strike', preview: 's' },
  inlineCode: { md: '`code`', hybrid: '.cm-sd-code', preview: 'code' },
  cloze: { md: '最高的山是{{玉山}}', hybrid: { selector: '.cm-sd-cloze', text: '最高的山是玉山' }, preview: '.sd-cloze' },
  underline: { md: '<u>底線</u>', hybrid: { selector: '.cm-sd-u', text: '底線' }, preview: 'u' },
  highlight: { md: '<mark>重點</mark>', hybrid: { selector: '.cm-sd-mark', text: '重點' }, preview: 'mark' },
  color: {
    md: '<span style="color: #d44c47">紅字</span>',
    hybrid: { selector: '.cm-sd-color[data-color="red"][style*="color"]', text: '紅字' },
    preview: 'span.sd-color[data-color="red"][style="color: #d44c47"]',
  },
}

let view: EditorView | null = null
afterEach(() => {
  view?.destroy()
  view = null
})

/** 混合模式、編輯器沒有焦點（每一行都顯示渲染後的樣子）。 */
function hybrid(md: string) {
  const parent = document.createElement('div')
  parent.style.width = '800px'
  document.body.appendChild(parent)
  view = new EditorView({
    parent,
    state: EditorState.create({ doc: md, extensions: [markdown({ base: markdownLanguage }), livePreview(), editorTheme] }),
  })
  ensureSyntaxTree(view.state, view.state.doc.length, 1000)
  view.dispatch({ effects: setPreviewFocus.of(false) })
  return view.contentDOM
}

function preview(md: string) {
  const el = document.createElement('div')
  el.innerHTML = renderMarkdown(md)
  return el
}

const ids = SLASH_COMMANDS.map((c) => c.id)

it('每個指令都有寫預期的渲染結果', () => {
  expect(Object.keys(RENDERS).sort()).toEqual([...ids].sort())
})

describe('預覽模式（也是分割模式的右邊）', () => {
  it.each(ids)('%s', (id) => {
    const { md, preview: sel } = RENDERS[id]
    expect(preview(md).querySelector(sel), sel).not.toBeNull()
  })
})

describe('混合模式', () => {
  const kind = (id: SlashCommandId) => {
    const h = RENDERS[id].hybrid
    return typeof h === 'string' ? 'selector' : 'selector' in h ? 'shows' : 'asIs' in h ? 'asIs' : 'gap'
  }
  const rendered = ids.filter((id) => kind(id) === 'selector')
  const shows = ids.filter((id) => kind(id) === 'shows')
  const asIs = ids.filter((id) => kind(id) === 'asIs')
  const gaps = ids.filter((id) => kind(id) === 'gap')

  it.each(rendered)('%s', (id) => {
    const { md, hybrid: sel } = RENDERS[id]
    expect(hybrid(md).querySelector(sel as string), sel as string).not.toBeNull()
  })

  it.each(shows)('%s', (id) => {
    const { selector, text } = RENDERS[id].hybrid as Shows
    const dom = hybrid(RENDERS[id].md)
    expect(dom.querySelector(selector), selector).not.toBeNull()
    expect(dom.textContent).toBe(text)
  })

  it.each(asIs)('%s：原樣顯示', (id) => {
    expect(hybrid(RENDERS[id].md).textContent).toBe(RENDERS[id].md)
  })

  // 還沒做到的：Markdown 原樣顯示（沒有被渲染）。做好之後這裡會失敗 → 把 RENDERS 改成 selector。
  it.each(gaps)('%s：已知差異，還沒做到', (id) => {
    const dom = hybrid(RENDERS[id].md)
    expect(dom.textContent, (RENDERS[id].hybrid as Gap).gap).toBe(RENDERS[id].md.replaceAll('\n', ''))
  })
})
