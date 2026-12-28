import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import ChatView from './ChatView.jsx'

vi.mock('../api.js', () => ({ api: vi.fn().mockResolvedValue({ agents: [], humans: [] }) }))
vi.mock('../hooks/useConversation.js', () => ({
  MAX_WINDOW_MESSAGES: 500,
  MOBILE_WINDOW_MESSAGES: 200,
  useConversation: () => ({
    connection: 'live', messages: [], rootMessage: null, hasOlder: false, loading: false,
    loadingOlder: false, sending: false, error: '', fanoutByMessage: {},
    clearError: () => {}, loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
    upsertMessages: () => {},
  }),
}))

const general = {
  id: 'general', name: 'ALL', kind: 'public', messageCount: 2, memberCount: 3, system: true, editable: false,
  lastMessage: { preview: 'hello', senderName: 'Coder', attachmentCount: 0, at: '2026-01-01T00:00:00Z' },
}
const coderDm = { id: 'dm-coder', name: 'coder', kind: 'dm', messageCount: 1, peer: { id: 'coder', name: 'coder', displayName: 'Coder' } }
const coder = { id: 'coder', name: 'coder', displayName: 'Coder', runtime: 'codex', status: 'active', started: true }

function stubMatchMedia(mobile) {
  vi.stubGlobal('matchMedia', (query) => ({
    matches: mobile && query === '(max-width: 700px)',
    media: query, addEventListener() {}, removeEventListener() {},
  }))
}

function renderChatView(overrides = {}) {
  const props = {
    channels: [general, coderDm], agents: [coder], computers: [],
    currentUser: { id: 'h-1', name: 'chen' }, selectedChannelId: 'general',
    onSelectChannel: vi.fn(), onOpenDm: vi.fn(), onCreateAgent: vi.fn(), onCreateMachine: vi.fn(),
    loadChannels: vi.fn().mockResolvedValue([general, coderDm]), onAgentEvent: vi.fn(), focusKey: 0,
    mobileChatOpen: false, onMobileChatOpen: vi.fn(),
    ...overrides,
  }
  const utils = render(<I18nProvider><ChatView {...props} /></I18nProvider>)
  return { ...utils, props }
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('mobile chat navigation', () => {
  it('shows the conversation list as the mobile home page and enters chat on tap', async () => {
    stubMatchMedia(true)
    const user = userEvent.setup()
    const { props, container } = renderChatView()
    expect(container.querySelector('.conversation-list')).toBeInTheDocument()
    expect(container.querySelector('.chat-main')).not.toBeInTheDocument()
    await user.click(screen.getByText('ALL'))
    expect(props.onSelectChannel).toHaveBeenCalledWith('general')
    expect(props.onMobileChatOpen).toHaveBeenCalledWith(true)
  })

  it('shows the activity board states on mobile DMs without adding badges to groups', async () => {
      stubMatchMedia(true)
      localStorage.setItem('agora-language', 'zh-CN')
      const agents = [coder, { ...coder, id: 'planner', name: 'planner', displayName: 'Planner' },
        { ...coder, id: 'reviewer', name: 'reviewer', displayName: 'Reviewer' }]
      renderChatView({ agents, boardAgents: [
        { id: coder.id, running: true, working: true },
        { id: 'planner', running: true, working: false },
      ] })
      expect(screen.getByRole('button', { name: /Coder.*工作中/ })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Planner.*空闲/ })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Reviewer.*掉线/ })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^ALL/ })).not.toHaveTextContent(/工作中|空闲|掉线/)
      await userEvent.setup().click(screen.getByRole('button', { name: '私信' }))
      expect(screen.queryByRole('button', { name: /^ALL/ })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Coder.*工作中/ })).toBeInTheDocument()
  })

  it('shows a back button on the mobile chat page that returns to the list', async () => {
    stubMatchMedia(true)
    const user = userEvent.setup()
    const { props, container } = renderChatView({ mobileChatOpen: true })
    expect(container.querySelector('.conversation-list')).not.toBeInTheDocument()
    expect(container.querySelector('.chat-main')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Back to conversations' }))
    expect(props.onMobileChatOpen).toHaveBeenCalledWith(false)
  })

  it('shows the agent activity summary row inside the mobile chat page', () => {
    // 手机端聊天页顶部也要有活动入口（群聊/私聊同待遇），不用退回列表页。
    stubMatchMedia(true)
    const { container } = renderChatView({
      mobileChatOpen: true,
      activitySummary: <button type="button" className="mobile-activity-summary">Agent activity</button>,
    })
    expect(container.querySelector('.chat-activity-row .mobile-activity-summary')).toBeInTheDocument()
  })

  it('does not render the activity row on desktop or without a selection', () => {
    stubMatchMedia(false)
    const { container } = renderChatView({
      activitySummary: <button type="button" className="mobile-activity-summary">Agent activity</button>,
    })
    expect(container.querySelector('.chat-activity-row')).not.toBeInTheDocument()
  })

  it('keeps the desktop sidebar layout without list page or back button', () => {
    stubMatchMedia(false)
    const { container } = renderChatView()
    expect(container.querySelector('.conversation-list')).not.toBeInTheDocument()
    expect(container.querySelector('.channel-sidebar')).toBeInTheDocument()
    expect(container.querySelector('.chat-main')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Back to conversations' })).not.toBeInTheDocument()
  })

  it('hides channel settings from members who do not own the channel', () => {
    stubMatchMedia(false)
    const owned = { id: 'team', name: 'team', kind: 'public', messageCount: 0, memberCount: 1, system: false, editable: true, ownerId: 'someone-else' }
    const first = renderChatView({ channels: [general, owned], selectedChannelId: 'team' })
    expect(screen.queryByRole('button', { name: 'Channel settings' })).not.toBeInTheDocument()
    first.unmount()
    renderChatView({
      channels: [general, { ...owned, ownerId: 'h-1' }], selectedChannelId: 'team',
    })
    expect(screen.getByRole('button', { name: 'Channel settings' })).toBeInTheDocument()
  })

  it('keeps the member count in the header and shows unread in the sidebar', () => {
    stubMatchMedia(false)
    const { container } = renderChatView({ unread: { counts: { [general.id]: 2 } } })
    expect(screen.getByText(/Humans and agents, one conversation · Members 3/)).toBeInTheDocument()
    expect([...container.querySelectorAll('.channels-section .channel-unread')].map((node) => node.textContent.trim())).toEqual(['2'])
    expect(container.querySelector('.channels-section .channel-count')).toBeNull()
  })
})