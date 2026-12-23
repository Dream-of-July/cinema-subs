export interface ClockSnapshot {
  positionMs: number
  running: boolean
  wallNow: number
  rate?: number
}

export class PlaybackClock {
  private readonly now: () => number
  private positionMs = 0
  private startedAt = 0
  private running = false
  private speed = 1

  constructor(now: () => number) {
    this.now = now
  }

  position(): number {
    return Math.max(0, this.exact())
  }

  /** Below zero while the film has not reached the first moment of the subtitles yet. */
  private exact(): number {
    return this.positionMs + (this.running ? (this.now() - this.startedAt) * this.speed : 0)
  }

  rate(): number {
    return this.speed
  }

  /** Changes how fast film time runs from here on, without moving the current position. */
  setRate(rate: number): void {
    this.seek(this.exact())
    this.speed = rate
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
    this.positionMs = this.running ? ms : Math.max(0, ms)
    if (this.running) this.startedAt = this.now()
  }

  nudge(deltaMs: number): void {
    this.seek(this.exact() + deltaMs)
  }

  snapshot(wallNow: number): ClockSnapshot {
    return { positionMs: this.position(), running: this.running, wallNow, rate: this.speed }
  }

  restore(snapshot: ClockSnapshot, wallNow: number): void {
    this.running = snapshot.running
    this.speed = snapshot.rate ?? 1
    const elapsed = snapshot.running ? Math.max(0, wallNow - snapshot.wallNow) * this.speed : 0
    this.seek(snapshot.positionMs + elapsed)
  }
}
