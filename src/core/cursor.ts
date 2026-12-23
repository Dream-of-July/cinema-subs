import type { Cue } from './types.ts'

export class CueCursor {
  private readonly cues: Cue[]
  private readonly maxEnds: number[]
  private readonly leafCount: number

  constructor(cues: readonly Cue[]) {
    this.cues = cues.filter(cue => cue.zh?.trim()).sort((a, b) => a.start - b.start)
    this.leafCount = 2 ** Math.ceil(Math.log2(Math.max(1, this.cues.length)))
    this.maxEnds = Array<number>(2 * this.leafCount).fill(-Infinity)
    for (let i = 0; i < this.cues.length; i++) this.maxEnds[this.leafCount + i] = this.cues[i].end
    for (let i = this.leafCount - 1; i > 0; i--) {
      this.maxEnds[i] = Math.max(this.maxEnds[2 * i], this.maxEnds[2 * i + 1])
    }
  }

  at(positionMs: number): Cue | null {
    const limit = this.bound(positionMs, true)
    return this.active(1, 0, this.leafCount, limit, positionMs)
  }

  next(positionMs: number): Cue | null {
    return this.cues[this.bound(positionMs, true)] ?? null
  }

  prev(positionMs: number): Cue | null {
    return this.cues[this.bound(positionMs, false) - 1] ?? null
  }

  private bound(positionMs: number, inclusive: boolean): number {
    let left = 0
    let right = this.cues.length
    while (left < right) {
      const mid = Math.floor((left + right) / 2)
      const start = this.cues[mid].start
      if (start < positionMs || (inclusive && start === positionMs)) left = mid + 1
      else right = mid
    }
    return left
  }

  private active(node: number, left: number, right: number, limit: number, positionMs: number): Cue | null {
    if (left >= limit || this.maxEnds[node] <= positionMs) return null
    if (right - left === 1) return this.cues[left]
    const mid = (left + right) / 2
    return this.active(2 * node + 1, mid, right, limit, positionMs)
      ?? this.active(2 * node, left, mid, limit, positionMs)
  }
}
