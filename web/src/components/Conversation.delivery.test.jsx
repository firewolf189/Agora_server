import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'public', name: 'ALL' }
const coder = { id: 'coder', name: 'coder', displayName: 'Coder', runtime: 'codex', status: 'active', started: true }
const message = {
  id: 'm1', seq: 1, senderType: 'human', senderName: 'chen', content: 'hi',
  createdAt: '2026-01-01T00:00:00Z', channelKind: 'public',
  fanout: [{ deliveryId: 'd1', agentName: 'Coder', state: 'acked' }],
  route: { state: 'awaiting_selection', candidateIds: ['coder'] },
}

function stubMatchMedia(mobile) {
  vi.stubGlobal('matchMedia', (query) => ({
    matches: mobile && query === '(max-width: 700px)',
    media: query, addEventListener() {}, removeEventListener() {},
  }))
}

function renderConversation() {
  const conversation = {
    messages: [message], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
    loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
  }
  return render(
    <I18nProvider>
      <Conversation channel={channel} agents={[coder]} humans={[]} currentUser={{ id: 'h-1', name: 'chen' }}
        conversation={conversation} draft="" onDraftChange={() => {}}
        onOpenThread={() => {}} onSent={() => {}} scrollPositions={{ current: new Map() }}
        mentions={[]} onMentionsChange={() => {}} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('per-message delivery and recipient-selection collapse', () => {
  it('collapses both blocks to one line on phones and expands on tap', async () => {
    stubMatchMedia(true)
    const user = userEvent.setup()
    renderConversation()
    expect(screen.getByRole('button', { name: /Wake · 1/ })).toBeInTheDocument()
    expect(screen.queryByText(/Accepted/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Select an agent to answer/ })).toBeInTheDocument()
    expect(screen.queryByText('No confident single recipient. Choose an agent:')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Wake · 1/ }))
    expect(screen.getByText(/Accepted/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Collapse wake deliveries' }))
    expect(screen.queryByText(/Accepted/)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Select an agent to answer/ }))
    expect(screen.getByText('No confident single recipient. Choose an agent:')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Coder' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Collapse agent selection' }))
    expect(screen.queryByText('No confident single recipient. Choose an agent:')).not.toBeInTheDocument()
  })

  it('keeps both blocks fully expanded on desktop', () => {
    stubMatchMedia(false)
    renderConversation()
    expect(screen.getByText(/Accepted/)).toBeInTheDocument()
    expect(screen.getByText('No confident single recipient. Choose an agent:')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Wake · 1/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Collapse wake deliveries' })).not.toBeInTheDocument()
  })
})