import { FORMAT_KEYS, FORMAT_MARKS } from '@share-doc/editor'
import { describe, expect, it } from 'vitest'
import { formatKey, keyParts, matchKey, SHORTCUT_GROUPS, SHORTCUTS } from '../src/shortcuts'

const key = (k: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey', boolean>> = {}) => ({
  key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods,
})

describe('matchKey', () => {
  it('Mod 接受 Ctrl 或 ⌘', () => {
    expect(matchKey(key('k', { ctrlKey: true }), 'Mod-k')).toBe(true)
    expect(matchKey(key('k', { metaKey: true }), 'Mod-k')).toBe(true)
    expect(matchKey(key('k'), 'Mod-k')).toBe(false)
  })

  it('其他修飾鍵要完全一樣', () => {
    expect(matchKey(key('p', { ctrlKey: true, shiftKey: true }), 'Mod-p')).toBe(false)
    expect(matchKey(key('F', { ctrlKey: true, shiftKey: true }), 'Mod-Shift-f')).toBe(true)
    expect(matchKey(key('f', { ctrlKey: true }), 'Mod-Shift-f')).toBe(false)
    expect(matchKey(key('\\', { ctrlKey: true, altKey: true }), 'Mod-\\')).toBe(false)
    expect(matchKey(key('\\', { ctrlKey: true }), 'Mod-\\')).toBe(true)
  })

  it('? 要按 Shift 才打得出來，不看 Shift；按著 Ctrl 不算', () => {
    expect(matchKey(key('?', { shiftKey: true }), '?')).toBe(true)
    expect(matchKey(key('?'), '?')).toBe(true)
    expect(matchKey(key('?', { ctrlKey: true, shiftKey: true }), '?')).toBe(false)
  })

  it('空白鍵', () => {
    expect(matchKey(key(' '), 'Space')).toBe(true)
  })
})

describe('按鍵的寫法', () => {
  it('Windows / Linux：Ctrl+Shift+F', () => {
    expect(formatKey('Mod-Shift-f', false)).toBe('Ctrl+Shift+F')
    expect(formatKey('Mod-\\', false)).toBe('Ctrl+\\')
    expect(formatKey('Mod-Alt-m', false)).toBe('Ctrl+Alt+M')
    expect(formatKey('Mod-Enter', false)).toBe('Ctrl+Enter')
  })

  it('macOS：⌘⇧F', () => {
    expect(formatKey('Mod-Shift-f', true)).toBe('⌘⇧F')
    expect(formatKey('Mod-Alt-m', true)).toBe('⌘⌥M')
    expect(keyParts('Mod-Enter', true)).toEqual(['⌘', '↩'])
  })

  it('滑鼠、方向鍵、空白鍵用畫面上的名稱', () => {
    const names = { click: '點一下', middleClick: '中鍵', space: '空白鍵' }
    expect(keyParts('Mod-Click', false, names)).toEqual(['Ctrl', '點一下'])
    expect(keyParts('MiddleClick', false, names)).toEqual(['中鍵'])
    expect(keyParts('Space', false, names)).toEqual(['空白鍵'])
    expect(keyParts('ArrowLeft', false)).toEqual(['←'])
    expect(keyParts('F2', false)).toEqual(['F2'])
  })
})

describe('快捷鍵表', () => {
  it('每一項都在某個分組裡、至少有一組按鍵', () => {
    for (const s of Object.values(SHORTCUTS)) {
      expect(SHORTCUT_GROUPS).toContain(s.group)
      expect(s.keys.length).toBeGreaterThan(0)
    }
  })

  it('格式的快捷鍵就是編輯器 keymap 用的那張表', () => {
    for (const m of FORMAT_MARKS) expect(SHORTCUTS[m].keys).toEqual([FORMAT_KEYS[m]])
  })

  it('鍵盤快捷鍵不重複（同一組按鍵不會做兩件事）', () => {
    const seen = new Map<string, string>()
    for (const [id, s] of Object.entries(SHORTCUTS)) {
      // 連按（repeat）：第一次本來就是別的快捷鍵
      // outsideEditor：在編輯器裡是別的快捷鍵（Ctrl+B 是粗體），編輯器外才是這一項
      if (s.typed || s.repeat || s.outsideEditor) continue
      for (const k of s.keys) {
        // Ctrl+點一下 在檔案樹和編輯器裡是不同的東西，滑鼠的不算
        if (/Click$/.test(k)) continue
        expect(seen.get(k), `${k}：${seen.get(k)} 和 ${id}`).toBeUndefined()
        seen.set(k, id)
      }
    }
  })
})
