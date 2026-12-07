import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from './api.js'

vi.mock('./authToken.js', () => ({
  getToken: () => null,
  clearToken: vi.fn(),
  UNAUTHORIZED_EVENT: 'agora-unauthorized',
}))

describe('api 网络超时', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('fetch 挂起 30s 后以 network_timeout 明确报错', async () => {
    // 模拟网络路径挂起：fetch 永久 pending，仅响应 abort 信号。
    vi.stubGlobal('fetch', (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))
    const pending = api('/api/computers')
    const assertion = expect(pending).rejects.toMatchObject({ code: 'network_timeout' })
    await vi.advanceTimersByTimeAsync(30_000)
    await assertion
  })

  it('timeoutMs 可覆盖默认预算', async () => {
    vi.stubGlobal('fetch', (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))
    const pending = api('/api/computers', { timeoutMs: 5_000 })
    const assertion = expect(pending).rejects.toMatchObject({ code: 'network_timeout' })
    await vi.advanceTimersByTimeAsync(5_000)
    await assertion
  })

  it('正常响应不受超时逻辑影响', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ computers: [] }),
    }))
    await expect(api('/api/computers')).resolves.toEqual({ computers: [] })
  })
})