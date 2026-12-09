import { describe, expect, it } from 'vitest'
import { arrowHead, regionOf } from '../src/components/BookAnnotate'

describe('regionOf', () => {
  it('不管往哪個方向拖，都是左上角加寬高', () => {
    expect(regionOf([10, 20], [110, 70])).toEqual({ x: 10, y: 20, width: 100, height: 50 })
    expect(regionOf([110, 70], [10, 20])).toEqual({ x: 10, y: 20, width: 100, height: 50 })
    expect(regionOf([110, 20], [10, 70])).toEqual({ x: 10, y: 20, width: 100, height: 50 })
  })
})

describe('arrowHead', () => {
  const points = (s: string) => s.split(' ').map((p) => p.split(',').map(Number) as [number, number])
  it('尖端在終點，另外兩個角在後面、對稱', () => {
    const [tip, a, b] = points(arrowHead([0, 0], [100, 0], 10))
    expect(tip).toEqual([100, 0])
    expect(a![0]).toBeLessThan(100)
    expect(a![0]).toBe(b![0])
    expect(a![1]).toBeCloseTo(-b![1], 5)
    expect(Math.hypot(a![0] - 100, a![1])).toBeCloseTo(10, 0)
  })
  it('往下的箭頭：兩個角在尖端上面', () => {
    const [tip, a, b] = points(arrowHead([50, 0], [50, 80], 10))
    expect(tip).toEqual([50, 80])
    expect(a![1]).toBeLessThan(80)
    expect(b![1]).toBeLessThan(80)
  })
})
