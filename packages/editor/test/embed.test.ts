// 嵌入頁面 `![[頁面]]`：預覽和混合模式都畫出一樣的外框，內容交給 mountEmbed；外框裡的標題點了打開那一頁。
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_EMBED_HEIGHT, parseEmbed } from '../src/embed'
import { livePreview, setPreviewFocus, type LivePreviewOptions } from '../src/live-preview'
import { createPreviewMount, renderMarkdown } from '../src/render'

describe('parseEmbed', () => {
  it('`|數字` 是高度，有上下限；不是數字就用預設高度', () => {
    expect(parseEmbed(' 儀表板 ', undefined)).toEqual({ target: '儀表板', height: DEFAULT_EMBED_HEIGHT })
    expect(parseEmbed('儀表板', '500')).toEqual({ target: '儀表板', height: 500 })
    expect(parseEmbed('儀表板', '5')).toEqual({ target: '儀表板', height: 80 })
    expect(parseEmbed('儀表板', '99999')).toEqual({ target: '儀表板', height: 4000 })
    expect(parseEmbed('儀表板', '別名')).toEqual({ target: '儀表板', height: DEFAULT_EMBED_HEIGHT })
  })
})

describe('預覽', () => {
  const setup = () => {
    const el = document.createElement('div')
    const mounted: string[] = []
    const released: string[] = []
    const opened: string[] = []
    const m = createPreviewMount(el, {
      mountEmbed: (box, target) => {
        mounted.push(target)
        box.textContent = `<${target}>`
        return () => released.push(target)
      },
      onOpenLink: (t, kind) => opened.push(`${kind}:${t}`),
    })
    return { el, show: (src: string) => m.update(renderMarkdown(src)), mounted, released, opened, destroy: m.destroy }
  }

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
    const mountEmbed = vi.fn((box: HTMLElement, target: string) => {
      box.textContent = `<${target}>`
      return () => {}
    })
    const v = make('第一行\n![[儀表板|240]]', { mountEmbed }, 0)
    const embed = v.contentDOM.querySelector<HTMLElement>('.cm-sd-embed')!
    expect(embed.dataset.embed).toBe('儀表板')
    expect(embed.querySelector<HTMLElement>('.sd-embed-content')!.style.height).toBe('240px')
    expect(mountEmbed).toHaveBeenCalledWith(expect.any(HTMLElement), '儀表板')
    v.dispatch({ selection: { anchor: v.state.doc.length } })
    expect(v.contentDOM.querySelector('.cm-sd-embed')).toBeNull()
    expect(v.contentDOM.querySelectorAll('.cm-line')[1]!.textContent).toBe('![[儀表板|240]]')
  })

  it('點標題打開那一頁，點標題列其他地方進入編輯', () => {
    const onOpenLink = vi.fn()
    const v = make('第一行\n![[儀表板]]', { onOpenLink }, 0)
    const embed = v.contentDOM.querySelector<HTMLElement>('.cm-sd-embed')!
    embed.querySelector('a')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(onOpenLink).toHaveBeenCalledWith('儀表板', 'wikilink', expect.any(HTMLElement))
    embed.querySelector('.sd-embed-head')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(v.state.selection.main.head).toBe(v.state.doc.length)
  })

  it('程式碼裡的 ![[…]] 不嵌入', () => {
    const v = make('```\n![[儀表板]]\n```\n\n結尾', {}, 0)
    v.dispatch({ effects: setPreviewFocus.of(false) })
    expect(v.contentDOM.querySelector('.cm-sd-embed')).toBeNull()
  })
})
