import { AppError } from './types.ts'

type Timer = ReturnType<typeof globalThis.setTimeout>

export interface RequestTimers {
  setTimer?: (callback: () => void, ms: number) => Timer
  clearTimer?: (timer: Timer) => void
}

/** 手机宿主在取消进行中的请求时可能直接抛错。取消只是收尾，不能把已经拿到的结果一起毁掉 */
export function quietAbort(controller: AbortController): void {
  try { controller.abort() } catch { /* 请求照样会自己结束 */ }
}

export async function requestDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>, ms: number, timers: RequestTimers, parent?: AbortSignal,
): Promise<T> {
  const controller = new AbortController()
  let rejectDeadline!: (error: AppError) => void
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject })
  const abort = () => {
    rejectDeadline(new AppError('ABORTED', '请求已取消'))
    quietAbort(controller)
  }
  if (parent?.aborted) throw new AppError('ABORTED', '请求已取消')

  parent?.addEventListener('abort', abort)
  const setTimer = timers.setTimer ?? ((callback, delay) => globalThis.setTimeout(callback, delay))
  const clearTimer = timers.clearTimer ?? (timer => globalThis.clearTimeout(timer))
  const timer = setTimer(() => {
    rejectDeadline(new AppError('REQUEST_TIMEOUT', '请求超时'))
    quietAbort(controller)
  }, ms)
  try {
    return await Promise.race([deadline, run(controller.signal)])
  } finally {
    clearTimer(timer)
    parent?.removeEventListener('abort', abort)
  }
}
