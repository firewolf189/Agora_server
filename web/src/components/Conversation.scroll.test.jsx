import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

// jsdom 没有真实布局（scrollHeight 恒 0），用 defineProperty 模拟一个
// 1000px 内容 / 400px 视口的滚动容器，才能断言「恢复到最底/上次位置」。
function fakeLayout(element) {
  Object.defineProperty(element, 'scrollHeight', { value: 1000, configurable: true })
  Object.defineProperty(element, 'clientHeight', { value: 400, configurable: true })
}

function conversationStub(over = {}) {
  return {
    messages: [], rootMessage: null, hasOlder: false, loading: true, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
    loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
    ...over,
  }
}

const message = (id, seq) => ({
  id, seq, senderType: 'human', senderName: 'chen', content: `msg ${seq}`,
  createdAt: new Date().toISOString(), channelKind: 'public',
})

function renderConversation(channel, conversation, scrollPositions) {
  return render(
    <I18nProvider>
      <Conversation channel={channel} agents={[]} humans={[]} currentUser={null}
        conversation={conversation} draft="" onDraftChange={() => {}}
        onOpenThread={() => {}} onSent={() => {}} scrollPositions={scrollPositions}
        mentions={[]} onMentionsChange={() => {}} />
    </I18nProvider>,
  )
}

const channelA = { id: 'ch-a', kind: 'public', name: 'alpha' }
const channelB = { id: 'ch-b', kind: 'public', name: 'beta' }

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('conversation scroll restore', () => {
  it('ignores clamp scroll events while loading so the saved position is not polluted to 0', () => {
    const scrollPositions = { current: new Map() }
    const { container } = renderConversation(channelA, conversationStub({ loading: true }), scrollPositions)
    const element = container.querySelector('.message-scroll')
    // 切换频道时内容被占位符替换，浏览器夹回 scrollTop=0 并触发 scroll。
    fireEvent.scroll(element, { target: { scrollTop: 0 } })
    expect(scrollPositions.current.has('ch-a')).toBe(false)
  })

  it('opens at the bottom and restores the user position after a channel round-trip', async () => {
    const scrollPositions = { current: new Map() }
    const loaded = (channel) => conversationStub({
      loading: false, messages: [message(`${channel.id}-1`, 1), message(`${channel.id}-2`, 2)],
    })
    const { container, rerender } = renderConversation(channelA, loaded(channelA), scrollPositions)
    const element = container.querySelector('.message-scroll')
    fakeLayout(element)
    // 首次打开无保存位置：落到最底。
    await waitFor(() => expect(element.scrollTop).toBe(1000))
    expect(scrollPositions.current.get('ch-a')).toBe(1000)

    // 用户上滚阅读历史：位置被缓存。
    fireEvent.scroll(element, { target: { scrollTop: 200 } })
    expect(scrollPositions.current.get('ch-a')).toBe(200)

    // 切去 B：loading 期间的 clamp 事件不得污染 B 的缓存。
    rerender(
      <I18nProvider>
        <Conversation channel={channelB} agents={[]} humans={[]} currentUser={null}
          conversation={conversationStub({ loading: true })} draft="" onDraftChange={() => {}}
          onOpenThread={() => {}} onSent={() => {}} scrollPositions={scrollPositions}
          mentions={[]} onMentionsChange={() => {}} />
      </I18nProvider>,
    )
    fireEvent.scroll(element, { target: { scrollTop: 0 } })
    expect(scrollPositions.current.has('ch-b')).toBe(false)

    // B 加载完成：无保存位置，落最底。
    rerender(
      <I18nProvider>
        <Conversation channel={channelB} agents={[]} humans={[]} currentUser={null}
          conversation={loaded(channelB)} draft="" onDraftChange={() => {}}
          onOpenThread={() => {}} onSent={() => {}} scrollPositions={scrollPositions}
          mentions={[]} onMentionsChange={() => {}} />
      </I18nProvider>,
    )
    await waitFor(() => expect(element.scrollTop).toBe(1000))

    // 切回 A：恢复用户上次的 200，而不是被污染后的 0。
    rerender(
      <I18nProvider>
        <Conversation channel={channelA} agents={[]} humans={[]} currentUser={null}
          conversation={loaded(channelA)} draft="" onDraftChange={() => {}}
          onOpenThread={() => {}} onSent={() => {}} scrollPositions={scrollPositions}
          mentions={[]} onMentionsChange={() => {}} />
      </I18nProvider>,
    )
    await waitFor(() => expect(element.scrollTop).toBe(200))
  })
})