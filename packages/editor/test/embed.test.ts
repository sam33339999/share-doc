// 嵌入頁面 `![[頁面]]`：預覽和混合模式都畫出一樣的外框，內容交給 mountEmbed；外框裡的標題點了打開那一頁。
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { autoEmbedHeight, embedResizeEdit, findEmbedInSource, MAX_AUTO_EMBED_HEIGHT, parseEmbed, resizeEmbedEdit } from '../src/embed'
import { livePreview, setPreviewFocus, type LivePreviewOptions } from '../src/live-preview'
import { createPreviewMount, renderMarkdown } from '../src/render'

describe('parseEmbed', () => {
  it('`|數字` 是固定高度，有上下限；沒寫或不是數字是自動高度（null）', () => {
    expect(parseEmbed(' 儀表板 ', undefined)).toEqual({ target: '儀表板', height: null })
    expect(parseEmbed('儀表板', '500')).toEqual({ target: '儀表板', height: 500 })
    expect(parseEmbed('儀表板', '5')).toEqual({ target: '儀表板', height: 80 })
    expect(parseEmbed('儀表板', '99999')).toEqual({ target: '儀表板', height: 4000 })
    expect(parseEmbed('儀表板', '別名')).toEqual({ target: '儀表板', height: null })
  })

  it('自動高度有上限：內容更長就在框裡捲動', () => {
    expect(autoEmbedHeight(123.4)).toBe(124)
    expect(autoEmbedHeight(5000)).toBe(MAX_AUTO_EMBED_HEIGHT)
    expect(autoEmbedHeight(0)).toBeGreaterThan(0)
  })
})

describe('寫回高度', () => {
  it('設定、改變、拿掉高度；目標照原文保留', () => {
    expect(resizeEmbedEdit('看 ![[ 儀表板 ]]', 2, 300)).toEqual({ from: 2, to: 12, insert: '![[ 儀表板 |300]]' })
    expect(resizeEmbedEdit('![[儀表板|300]]', 0, 420)).toEqual({ from: 0, to: 12, insert: '![[儀表板|420]]' })
    expect(resizeEmbedEdit('![[儀表板|300]]', 0, null)).toEqual({ from: 0, to: 12, insert: '![[儀表板]]' })
    expect(resizeEmbedEdit('![[儀表板]]', 0, null)).toBeNull()
    expect(resizeEmbedEdit('![[儀表板]]', 0, 10)?.insert).toBe('![[儀表板|80]]')
  })

  it('預覽：從段落的行號、目標、第幾個找回原文', () => {
    const text = '開頭\n\n![[甲]] ![[乙]]\n![[甲|200]]'
    expect(findEmbedInSource(text, 2, '甲', 1)).toBe(text.lastIndexOf('![[甲'))
    expect(findEmbedInSource(text, 2, '乙', 0)).toBe(text.indexOf('![[乙'))
    expect(findEmbedInSource(text, 2, '丙', 0)).toBeNull()
    expect(embedResizeEdit(text, 2, '甲', 1, null)?.insert).toBe('![[甲]]')
  })
})

describe('預覽', () => {
  const setup = () => {
    const el = document.createElement('div')
    const mounted: string[] = []
    const released: string[] = []
    const opened: string[] = []
    const m = createPreviewMount(el, {
      mountEmbed: (box, { target }) => {
        mounted.push(target)
        box.textContent = `<${target}>`
        return () => released.push(target)
      },
      onOpenLink: (t, kind) => opened.push(`${kind}:${t}`),
      onResizeEmbed: (line, target, nth, height) => resized.push({ line, target, nth, height }),
    })
    return { el, show: (src: string) => m.update(renderMarkdown(src)), mounted, released, opened, resized, destroy: m.destroy }
  }
  const resized: { line: number; target: string; nth: number; height: number | null }[] = []
  afterEach(() => void resized.splice(0))
  const drag = (handle: HTMLElement, dy: number) => {
    handle.dispatchEvent(new PointerEvent('pointerdown', { clientY: 100, button: 0, bubbles: true }))
    handle.dispatchEvent(new PointerEvent('pointermove', { clientY: 100 + dy }))
    handle.dispatchEvent(new PointerEvent('pointerup', { clientY: 100 + dy }))
  }

  it('沒寫高度是自動高度：盒子不設高度，交給內容', () => {
    const { el, show } = setup()
    show('![[儀表板]]')
    const embed = el.querySelector<HTMLElement>('.sd-embed')!
    expect(embed.dataset.height).toBeUndefined()
    expect(embed.querySelector<HTMLElement>('.sd-embed-content')!.style.height).toBe('')
  })

  it('拖曳底部的把手：回報段落的行號、目標、第幾個、新的高度；雙擊回到自動', () => {
    const { el, show } = setup()
    show('開頭\n\n![[甲]] ![[甲|200]]')
    const second = el.querySelectorAll<HTMLElement>('.sd-embed')[1]!
    const handle = second.querySelector<HTMLElement>('[data-testid="embed-resize"]')!
    drag(handle, 100) // 測試環境量不到高度（0），拉 100 → 100px
    expect(resized).toEqual([{ line: 2, target: '甲', nth: 1, height: 100 }])
    expect(second.querySelector<HTMLElement>('.sd-embed-content')!.style.height).toBe('100px')
    handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(resized[1]).toEqual({ line: 2, target: '甲', nth: 1, height: null })
    // 已經是自動高度的，雙擊不用改
    el.querySelector<HTMLElement>('.sd-embed [data-testid="embed-resize"]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(resized).toHaveLength(2)
  })

  it('唯讀（沒有 onResizeEmbed）就沒有把手', () => {
    const el = document.createElement('div')
    createPreviewMount(el, {}).update(renderMarkdown('![[儀表板]]'))
    expect(el.querySelector('[data-testid="embed-resize"]')).toBeNull()
  })

  it('畫出外框，內容交給 mountEmbed；不再是「! + 連結」', () => {
    const { el, show, mounted } = setup()
    show('前面\n\n![[儀表板]]')
    const embed = el.querySelector<HTMLElement>('.sd-embed')!
    expect(embed.dataset.embed).toBe('儀表板')
    expect(embed.querySelector('.sd-embed-content')!.textContent).toBe('<儀表板>')
    expect(mounted).toEqual(['儀表板'])
    expect(el.textContent).not.toContain('!')
  })

  it('沒改到的區塊不重新掛；拿掉時清掉', () => {
    const { show, mounted, released } = setup()
    show('第一段\n\n![[儀表板]]')
    show('第一段改了\n\n![[儀表板]]')
    expect(mounted).toEqual(['儀表板'])
    show('第一段改了')
    expect(released).toEqual(['儀表板'])
  })

  it('點標題打開那一頁', () => {
    const { el, show, opened } = setup()
    show('![[儀表板]]')
    el.querySelector<HTMLElement>('.sd-embed-head a')!.click()
    expect(opened).toEqual(['wikilink:儀表板'])
  })

  it('版面容器裡也可以嵌入', () => {
    const { el, show, mounted } = setup()
    show(':::row\n![[左邊]]\n|||\n![[右邊]]\n:::')
    expect([...el.querySelectorAll<HTMLElement>('.sd-row .sd-embed')].map((e) => e.dataset.embed)).toEqual(['左邊', '右邊'])
    expect(mounted).toEqual(['左邊', '右邊'])
  })

  it('程式碼裡的 ![[…]] 照原文顯示', () => {
    const el = document.createElement('div')
    el.innerHTML = renderMarkdown('`![[儀表板]]`\n\n```\n![[儀表板]]\n```')
    expect(el.querySelector('.sd-embed')).toBeNull()
    expect(el.querySelectorAll('code')[0]!.textContent).toBe('![[儀表板]]')
  })

  it('一般的 [[連結]] 不受影響', () => {
    const el = document.createElement('div')
    el.innerHTML = renderMarkdown('看 [[儀表板]]！')
    expect(el.querySelector('.sd-embed')).toBeNull()
    expect(el.querySelector('[data-wikilink="儀表板"]')).not.toBeNull()
  })
})

describe('混合模式', () => {
  let view: EditorView | null = null
  afterEach(() => {
    view?.destroy()
    view = null
  })

  function make(doc: string, opts: LivePreviewOptions, cursor: number) {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    view = new EditorView({
      parent,
      state: EditorState.create({ doc, selection: { anchor: cursor }, extensions: [markdown({ base: markdownLanguage }), livePreview(opts)] }),
    })
    ensureSyntaxTree(view.state, view.state.doc.length, 1000)
    view.dispatch({ selection: { anchor: cursor }, effects: setPreviewFocus.of(true) })
    return view
  }

  it('游標不在那一行時顯示嵌入的頁面，移進去顯示原文', () => {
    const mountEmbed = vi.fn((box: HTMLElement, { target }: { target: string }) => {
      box.textContent = `<${target}>`
      return () => {}
    })
    const v = make('第一行\n![[儀表板|240]]', { mountEmbed }, 0)
    const embed = v.contentDOM.querySelector<HTMLElement>('.cm-sd-embed')!
    expect(embed.dataset.embed).toBe('儀表板')
    expect(embed.querySelector<HTMLElement>('.sd-embed-content')!.style.height).toBe('240px')
    expect(mountEmbed).toHaveBeenCalledWith(expect.any(HTMLElement), { target: '儀表板', height: 240 })
    v.dispatch({ selection: { anchor: v.state.doc.length } })
    expect(v.contentDOM.querySelector('.cm-sd-embed')).toBeNull()
    expect(v.contentDOM.querySelectorAll('.cm-line')[1]!.textContent).toBe('![[儀表板|240]]')
  })

  it('點標題打開那一頁，點框上其他地方（標題列、說明）進入編輯', () => {
    const onOpenLink = vi.fn()
    const v = make('第一行\n![[儀表板]]', { onOpenLink }, 0)
    const embed = v.contentDOM.querySelector<HTMLElement>('.cm-sd-embed')!
    embed.querySelector('a')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(onOpenLink).toHaveBeenCalledWith('儀表板', 'wikilink', expect.any(HTMLElement))
    embed.querySelector('.sd-embed-head')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(v.state.selection.main.head).toBe(v.state.doc.length)
    v.dispatch({ selection: { anchor: 0 } })
    // 內容是「找不到頁面」這類說明（不是 iframe）時，點了也進入編輯
    const notice = document.createElement('span')
    embed.querySelector('.sd-embed-content')!.appendChild(notice)
    notice.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(v.state.selection.main.head).toBe(v.state.doc.length)
  })

  it('拖曳底部的把手寫回 `|高度`，雙擊拿掉', () => {
    const v = make('第一行\n看 ![[儀表板]]', {}, 0)
    const handle = () => v.contentDOM.querySelector<HTMLElement>('.cm-sd-embed [data-testid="embed-resize"]')!
    handle().dispatchEvent(new PointerEvent('pointerdown', { clientY: 100, button: 0, bubbles: true }))
    handle().dispatchEvent(new PointerEvent('pointermove', { clientY: 400 }))
    handle().dispatchEvent(new PointerEvent('pointerup', { clientY: 400 }))
    // 從框原本的高度往下拉 300px
    const m = /^第一行\n看 !\[\[儀表板\|(\d+)\]\]$/.exec(v.state.doc.toString())
    expect(m, v.state.doc.toString()).not.toBeNull()
    expect(Number(m![1])).toBeGreaterThanOrEqual(300)
    handle().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(v.state.doc.toString()).toBe('第一行\n看 ![[儀表板]]')
  })

  it('唯讀的編輯器沒有把手', () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    view = new EditorView({
      parent,
      state: EditorState.create({ doc: '![[儀表板]]\n', extensions: [markdown({ base: markdownLanguage }), livePreview(), EditorState.readOnly.of(true)] }),
    })
    expect(view.contentDOM.querySelector('.cm-sd-embed')).not.toBeNull()
    expect(view.contentDOM.querySelector('[data-testid="embed-resize"]')).toBeNull()
  })

  it('程式碼裡的 ![[…]] 不嵌入', () => {
    const v = make('```\n![[儀表板]]\n```\n\n結尾', {}, 0)
    v.dispatch({ effects: setPreviewFocus.of(false) })
    expect(v.contentDOM.querySelector('.cm-sd-embed')).toBeNull()
  })
})

describe('混合模式的圖片大小選單', () => {
  it('選了大小寫回原文，原尺寸拿掉大小', async () => {
    const parent = document.createElement('div')
    document.body.appendChild(parent)
    const labels = { hint: '拖曳調整寬度', small: '小', medium: '中', large: '大', original: '原尺寸' }
    const doc = '第一行\n![圖](data:image/png;base64,iVBORw0KGgo=)'
    const v = new EditorView({
      parent,
      state: EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), livePreview({ imageResizeLabels: labels })] }),
    })
    ensureSyntaxTree(v.state, v.state.doc.length, 1000)
    v.dispatch({ effects: setPreviewFocus.of(false) })
    v.contentDOM.querySelector<HTMLButtonElement>('[data-testid="image-size-large"]')!.click()
    expect(v.state.doc.toString()).toBe('第一行\n![圖|720](data:image/png;base64,iVBORw0KGgo=)')
    v.contentDOM.querySelector<HTMLButtonElement>('[data-testid="image-size-original"]')!.click()
    expect(v.state.doc.toString()).toBe(doc)
    v.destroy()
    parent.remove()
  })
})
