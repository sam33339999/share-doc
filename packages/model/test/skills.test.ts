import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { putSharedSkill, readSharedSkills, removeSharedSkill, skillsMap, type SharedSkill } from '../src/skills'

const blob = (c: string) => c.repeat(64)
const skill = (over: Partial<SharedSkill> = {}): SharedSkill => ({ id: 'web', name: 'web', description: 'Modern web.', blob: blob('a'), files: 3, skipped: 1, installed: 100, ...over })

describe('工作區共用的 skill', () => {
  it('新增、照名稱排、更新是整個換掉、移除', () => {
    const doc = new Y.Doc()
    putSharedSkill(doc, skill())
    putSharedSkill(doc, skill({ id: 'a11y', name: 'a11y', files: 0, skipped: 0 }))
    expect(readSharedSkills(doc).map((s) => s.id)).toEqual(['a11y', 'web'])
    expect(readSharedSkills(doc)[1]).toEqual(skill())
    putSharedSkill(doc, skill({ blob: blob('b'), files: 5, installed: 200 }))
    expect(readSharedSkills(doc)[1]).toMatchObject({ blob: blob('b'), files: 5, installed: 200 })
    removeSharedSkill(doc, 'web')
    expect(readSharedSkills(doc).map((s) => s.id)).toEqual(['a11y'])
  })
  it('同步到另一台裝置', () => {
    const a = new Y.Doc()
    const b = new Y.Doc()
    putSharedSkill(a, skill())
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    expect(readSharedSkills(b)).toEqual([skill()])
  })
  it('沒有名稱、說明或 blob 不對的不能存；讀的時候壞掉的略過', () => {
    const doc = new Y.Doc()
    expect(() => putSharedSkill(doc, skill({ blob: 'nope' }))).toThrow()
    expect(() => putSharedSkill(doc, skill({ description: ' ' }))).toThrow()
    skillsMap(doc).set('bad', { name: 'bad', description: 'x', blob: 'short' })
    skillsMap(doc).set('junk', 'text')
    skillsMap(doc).set('ok', { name: 'ok', description: 'x', blob: blob('c'), files: 'many' })
    expect(readSharedSkills(doc)).toEqual([{ id: 'ok', name: 'ok', description: 'x', blob: blob('c'), files: 0, skipped: 0, installed: 0 }])
  })
})
