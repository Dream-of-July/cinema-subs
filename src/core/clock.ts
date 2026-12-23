export interface ClockSnapshot {
  positionMs: number
  running: boolean
  wallNow: number
}

export class PlaybackClock {
  private readonly now: () => number
  private positionMs = 0
  private startedAt = 0
  private running = false

  constructor(now: () => number) {
    this.now = now
  }

  position(): number {
    return Math.max(0, this.positionMs + (this.running ? this.now() - this.startedAt : 0))
  }

  isRunning(): boolean {
    return this.running
  }

  start(positionMs: number): void {
    this.running = true
    this.seek(positionMs)
  }

  pause(): void {
    this.positionMs = this.position()
    this.running = false
  }

  resume(): void {
    if (!this.running) this.start(this.positionMs)
  }

  seek(ms: number): void {
    this.positionMs = Math.max(0, ms)
    if (this.running) this.startedAt = this.now()
  }

  nudge(deltaMs: number): void {
    this.seek(this.position() + deltaMs)
  }

  snapshot(wallNow: number): ClockSnapshot {
    return { positionMs: this.position(), running: this.running, wallNow }
  }

  restore(snapshot: ClockSnapshot, wallNow: number): void {
    this.running = snapshot.running
    const elapsed = snapshot.running ? Math.max(0, wallNow - snapshot.wallNow) : 0
    this.seek(snapshot.positionMs + elapsed)
  }
}
