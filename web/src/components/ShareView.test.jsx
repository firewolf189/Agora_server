import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyText } from '../clipboard.js'
import { useSharedConversation } from '../hooks/useSharedConversation.js'
import { I18nProvider } from '../i18n.jsx'
import ShareView from './ShareView.jsx'

vi.mock('../clipboard.js', () => ({ copyText: vi.fn() }))
vi.mock('../hooks/useSharedConversation.js', () => ({ useSharedConversation: vi.fn() }))

const channel = { id: 'ch-1', name: '分享频道', kind: 'public', system: false }
const message = {
  id: 'm-1', channelId: 'ch-1', channelKind: 'public', senderId: 'h-1', senderType: 'human',
  senderName: '群主', content: '只读消息', seq: 1, createdAt: '2026-12-09T00:00:00Z',
  threadId: null, replyCount: 0, attachments: [],
}

function stubConversation(overrides = {}) {
  useSharedConversation.mockReturnValue({
    meta: {
      channel,
      parent: null,
      member: false,
      share: { createdAt: '2026-12-09T00:00:00Z', createdBy: { displayName: '群主' } },
    },
    messages: [message],
    rootMessage: null,
    hasOlder: false,
    loading: false,
    loadingOlder: false,
    connection: 'live',
    error: '',
    errorCode: null,
    loadOlder: vi.fn(),
    ...overrides,
  })
}

function renderShare() {
  return render(
    <I18nProvider>
      <ShareView token="tok_123" currentUser={{ id: 'h-2', name: 'outsider' }} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
  vi.mocked(copyText).mockResolvedValue(true)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  localStorage.clear()
})

describe('share view', () => {
  it('renders the shared conversation without any composer or reply controls', async () => {
    stubConversation()
    renderShare()

    expect(screen.getByText('Read-only share')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '#分享频道' })).toBeInTheDocument()
    expect(screen.getByText('只读消息')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send message' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reply in thread' })).not.toBeInTheDocument()
    // 非成员不展示跳回工作台入口；链接本身可直接复制。
    expect(screen.queryByRole('link', { name: 'Open in workspace' })).not.toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(copyText).toHaveBeenCalledWith(window.location.href)
    expect(await screen.findByText('Share link copied.')).toBeInTheDocument()
  })

  it('shows the workspace entry for members and maps invalid links to a localized message', () => {
    stubConversation({
      meta: {
        channel: { id: 'ch-1', name: 'ALL', kind: 'public', system: true },
        parent: null,
        member: true,
        share: { createdAt: '2026-12-09T00:00:00Z', createdBy: { displayName: '群主' } },
      },
      messages: [],
    })
    const { unmount } = renderShare()
    expect(screen.getByRole('link', { name: 'Open in workspace' })).toHaveAttribute('href', expect.stringMatching(/\/chat\/all$/))
    unmount()

    stubConversation({ meta: null, messages: [], error: 'share link is invalid', errorCode: 'share_not_found' })
    renderShare()
    expect(screen.getByRole('heading', { name: 'Unable to open this share' })).toBeInTheDocument()
    expect(screen.getByText('This share link is invalid or has been stopped.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to workspace' })).toHaveAttribute('href', expect.stringMatching(/\/$/))
  })
})
