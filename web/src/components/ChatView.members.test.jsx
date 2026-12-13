import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api.js'
import { I18nProvider } from '../i18n.jsx'
import { useConversation } from '../hooks/useConversation.js'
import ChatView from './ChatView.jsx'

// 回归：被禁言者自己的客户端在 channel.members.changed 后必须重取成员，
// 否则「已禁言」徽章与输入框禁言提示停留在旧数据上，用户不知道自己被禁言。
vi.mock('../api.js', () => ({ api: vi.fn() }))
vi.mock('../hooks/useConversation.js', () => ({
  MAX_WINDOW_MESSAGES: 500,
  MOBILE_WINDOW_MESSAGES: 200,
  useConversation: vi.fn(),
}))

const channel = { id: 'ch-1', name: '共享群', kind: 'public', messageCount: 0, memberCount: 2, system: false, editable: true, ownerId: 'h-1' }
const currentUser = { id: 'h-2', name: 'muyao', displayName: 'Muyao' }
let humans = []
let conversationOptions = null

function conversationStub() {
  return {
    connection: 'live', messages: [], rootMessage: null, hasOlder: false, loading: false,
    loadingOlder: false, sending: false, error: '', errorCode: null, fanoutByMessage: {},
    clearError: () => {}, loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
    upsertMessages: () => {},
  }
}

function renderChatView() {
  return render(
    <I18nProvider>
      <ChatView channels={[channel]} agents={[]} computers={[]} currentUser={currentUser}
        selectedChannelId="ch-1" onSelectChannel={vi.fn()} onOpenDm={vi.fn()}
        onCreateAgent={vi.fn()} onCreateMachine={vi.fn()}
        loadChannels={vi.fn().mockResolvedValue([channel])} onAgentEvent={vi.fn()} focusKey={0}
        mobileChatOpen={false} onMobileChatOpen={vi.fn()} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
  vi.stubGlobal('matchMedia', (query) => ({
    matches: false, media: query, addEventListener() {}, removeEventListener() {},
  }))
  humans = [
    { id: 'h-1', name: 'chen', displayName: 'Chen', role: 'owner', mutedAt: null },
    { id: 'h-2', name: 'muyao', displayName: 'Muyao', role: 'member', mutedAt: null },
  ]
  conversationOptions = null
  api.mockImplementation((path) => (path.endsWith('/members')
    ? Promise.resolve({ agents: [], humans })
    : Promise.resolve({})))
  useConversation.mockImplementation((channelId, options) => {
    conversationOptions = options
    return conversationStub()
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  localStorage.clear()
})

describe('members changed refresh', () => {
  it('refetches members on channel.members.changed so the muted notice appears without reload', async () => {
    renderChatView()
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/channels/ch-1/members'))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()

    // 群主在另一端禁言了自己：SSE 只带失效信号，成员数据需重取。
    humans = humans.map((human) => (human.id === 'h-2' ? { ...human, mutedAt: '2026-12-08T03:37:49Z' } : human))
    await act(async () => {
      conversationOptions.onMembersChanged({ channelId: 'ch-1', parentChannelId: null })
    })
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('You are muted in this channel'))
    expect(api.mock.calls.filter(([path]) => path === '/api/channels/ch-1/members').length).toBe(2)
  })

  it('ignores members changed events for unrelated channels', async () => {
    renderChatView()
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/channels/ch-1/members'))
    await act(async () => {
      conversationOptions.onMembersChanged({ channelId: 'other-channel', parentChannelId: null })
    })
    expect(api.mock.calls.filter(([path]) => path === '/api/channels/ch-1/members').length).toBe(1)
  })
})