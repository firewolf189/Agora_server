import '@testing-library/jest-dom/vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'
import { MAX_WINDOW_MESSAGES, useConversation } from './useConversation.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))
vi.mock('../sse.js', () => ({
  watchSSE: () => () => {},
  createReconnectBackoff: () => ({ next: () => 1000, reset: () => {} }),
}))

// 捕获 SSE 监听器，测试里手动派发 message.created 模拟机器人刷屏。
class FakeEventSource {
  static instances = []
  constructor(url) {
    this.url = url
    this.listeners = {}
    FakeEventSource.instances.push(this)
  }
  addEventListener(type, handler) {
    (this.listeners[type] ||= []).push(handler)
  }
  close() {}
  emit(type, payload) {
    for (const handler of this.listeners[type] || []) handler({ data: JSON.stringify(payload) })
  }
}

const pageMessage = (seq) => ({
  id: `m-${seq}`, seq, senderType: 'agent', senderName: 'bot', content: `msg ${seq}`,
  createdAt: new Date().toISOString(), channelKind: 'public',
})

function wrapper({ children }) {
  return <I18nProvider>{children}</I18nProvider>
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
  FakeEventSource.instances = []
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.mocked(api).mockResolvedValue({
    messages: Array.from({ length: MAX_WINDOW_MESSAGES }, (_, index) => pageMessage(index + 1)),
    rootMessage: null,
    has_older: false,
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  localStorage.clear()
})

describe('conversation window trimming', () => {
  it('trims the oldest messages at the bottom and exposes them via hasOlder', async () => {
    const stickToBottom = { current: true }
    const { result } = renderHook(() => useConversation('ch-1', { stickToBottom }), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.messages).toHaveLength(MAX_WINDOW_MESSAGES)
    expect(result.current.hasOlder).toBe(false)

    act(() => {
      FakeEventSource.instances.at(-1).emit('message.created', { message: pageMessage(MAX_WINDOW_MESSAGES + 1) })
    })

    // 超限后裁掉最旧一条：窗口回到上限，历史可经 loadOlder 拉回。
    await waitFor(() => expect(result.current.messages[0].seq).toBe(2))
    expect(result.current.messages).toHaveLength(MAX_WINDOW_MESSAGES)
    expect(result.current.messages.at(-1).seq).toBe(MAX_WINDOW_MESSAGES + 1)
    expect(result.current.hasOlder).toBe(true)
  })

  it('does not trim while the user is reading history away from the bottom', async () => {
    const stickToBottom = { current: false }
    const { result } = renderHook(() => useConversation('ch-1', { stickToBottom }), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => {
      FakeEventSource.instances.at(-1).emit('message.created', { message: pageMessage(MAX_WINDOW_MESSAGES + 1) })
    })

    // 上滑阅读时不裁：裁掉顶部内容会让视口跳变。
    await waitFor(() => expect(result.current.messages).toHaveLength(MAX_WINDOW_MESSAGES + 1))
    expect(result.current.messages[0].seq).toBe(1)
    expect(result.current.hasOlder).toBe(false)
  })

  it('keeps appending without trimming below the window cap', async () => {
    vi.mocked(api).mockResolvedValue({ messages: [pageMessage(1)], rootMessage: null, has_older: false })
    const stickToBottom = { current: true }
    const { result } = renderHook(() => useConversation('ch-1', { stickToBottom }), { wrapper })
    await waitFor(() => expect(result.current.loading).toBe(false))

    act(() => {
      FakeEventSource.instances.at(-1).emit('message.created', { message: pageMessage(2) })
    })

    await waitFor(() => expect(result.current.messages).toHaveLength(2))
    expect(result.current.hasOlder).toBe(false)
  })
})