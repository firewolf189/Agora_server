import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchSSE, createReconnectBackoff } from './sse.js'

// 最小 EventSource 替身：只保留 watchSSE 依赖的 addEventListener/close。
function makeSource() {
  const listeners = {}
  return {
    closed: false,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn) },
    emit(type) { for (const fn of listeners[type] || []) fn({ data: '{}' }) },
    close() { this.closed = true },
  }
}

describe('watchSSE', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('heartbeat 持续到达时不判死', () => {
    const source = makeSource()
    const onDead = vi.fn()
    watchSSE(source, onDead)
    for (let i = 0; i < 6; i += 1) {
      vi.advanceTimersByTime(15_000)
      source.emit('heartbeat')
    }
    expect(onDead).not.toHaveBeenCalled()
    expect(source.closed).toBe(false)
  })

  it('超过 45s 无任何事件即 close 并回调 onDead', () => {
    const source = makeSource()
    const onDead = vi.fn()
    watchSSE(source, onDead)
    vi.advanceTimersByTime(44_000)
    expect(onDead).not.toHaveBeenCalled()
    vi.advanceTimersByTime(6_000)
    expect(source.closed).toBe(true)
    expect(onDead).toHaveBeenCalledTimes(1)
    // 判死后定时器已清，不会重复回调。
    vi.advanceTimersByTime(120_000)
    expect(onDead).toHaveBeenCalledTimes(1)
  })

  it('业务事件同样刷新存活时间戳', () => {
    const source = makeSource()
    const onDead = vi.fn()
    const seen = vi.fn()
    watchSSE(source, onDead)
    source.addEventListener('machine.status', seen)
    vi.advanceTimersByTime(40_000)
    source.emit('machine.status')
    expect(seen).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(40_000)
    expect(onDead).not.toHaveBeenCalled()
    vi.advanceTimersByTime(10_000)
    expect(onDead).toHaveBeenCalledTimes(1)
  })

  it('返回的 stop 清理定时器并关闭连接', () => {
    const source = makeSource()
    const onDead = vi.fn()
    const stop = watchSSE(source, onDead)
    stop()
    expect(source.closed).toBe(true)
    vi.advanceTimersByTime(120_000)
    expect(onDead).not.toHaveBeenCalled()
  })
})

describe('createReconnectBackoff', () => {
  it('指数退避并封顶 30s，reset 后归零', () => {
    const backoff = createReconnectBackoff()
    expect([
      backoff.next(), backoff.next(), backoff.next(),
      backoff.next(), backoff.next(), backoff.next(), backoff.next(),
    ]).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000])
    backoff.reset()
    expect(backoff.next()).toBe(1_000)
  })

  it('支持自定义 base 与上限', () => {
    const backoff = createReconnectBackoff({ baseMs: 500, maxMs: 1_500 })
    expect([backoff.next(), backoff.next(), backoff.next()]).toEqual([500, 1_000, 1_500])
  })
})