import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'public', name: '共享群' }
const currentUser = { id: 'h-2', name: 'muyao', displayName: 'Muyao' }

function renderConversation(humans, conversationPatch = {}) {
  const conversation = {
    messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
    loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
    ...conversationPatch,
  }
  return render(
    <I18nProvider>
      <Conversation channel={channel} agents={[]} humans={humans} currentUser={currentUser}
        conversation={conversation} draft="想说话" onDraftChange={() => {}}
        onOpenThread={() => {}} onSent={() => {}} scrollPositions={{ current: new Map() }}
        mentions={[]} onMentionsChange={() => {}} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
  vi.stubGlobal('matchMedia', (query) => ({
    matches: false, media: query, addEventListener() {}, removeEventListener() {},
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('muted member composer', () => {
  it('shows a persistent notice and disables sending when I am muted', () => {
    renderConversation([{ ...currentUser, mutedAt: '2026-12-08T01:00:00Z' }])
    expect(screen.getByRole('status')).toHaveTextContent('You are muted in this channel')
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
  })

  it('keeps the composer usable when I am not muted', () => {
    renderConversation([currentUser, { id: 'h-3', name: 'other', displayName: 'Other', mutedAt: '2026-12-08T01:00:00Z' }])
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled()
  })

  it('renders a friendly mute error with the owner name instead of the raw server message', () => {
    const owner = { id: 'h-1', name: 'chencheng', displayName: 'Chencheng', role: 'owner' }
    renderConversation([owner, { ...currentUser, mutedAt: '2026-12-08T01:00:00Z' }], {
      error: 'you are muted in this channel and cannot send messages',
      errorCode: 'member_muted',
    })
    const banner = screen.getByRole('alert')
    expect(banner).toHaveTextContent('You have been muted in this channel by the owner. Please contact Chencheng.')
    expect(banner).not.toHaveTextContent('you are muted in this channel and cannot send messages')
  })

  it('shows the exact Chinese wording when the language is zh-CN', () => {
    localStorage.setItem('agora-language', 'zh-CN')
    const owner = { id: 'h-1', name: 'chencheng', displayName: 'chencheng', role: 'owner' }
    renderConversation([owner, { ...currentUser, mutedAt: '2026-12-08T01:00:00Z' }], {
      error: 'you are muted in this channel and cannot send messages',
      errorCode: 'member_muted',
    })
    expect(screen.getByRole('alert')).toHaveTextContent('您已被群主在本群禁言，请联系群主chencheng。')
  })

  it('falls back to a generic owner wording when the owner is not in the human list', () => {
    renderConversation([{ ...currentUser, mutedAt: '2026-12-08T01:00:00Z' }], {
      error: 'you are muted in this channel and cannot send messages',
      errorCode: 'member_muted',
    })
    expect(screen.getByRole('alert')).toHaveTextContent('You have been muted in this channel by the owner. Please contact the owner.')
  })
})
