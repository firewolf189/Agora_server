import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'public', name: 'ALL' }
const coder = { id: 'coder', name: 'coder', displayName: 'Coder', runtime: 'codex', status: 'active', started: true }

function stubMatchMedia(mobile) {
  vi.stubGlobal('matchMedia', (query) => ({
    matches: mobile && query === '(max-width: 700px)',
    media: query, addEventListener() {}, removeEventListener() {},
  }))
}

function renderConversation({ draft = '', agents = [coder] } = {}) {
  const conversation = {
    messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
    loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
  }
  return render(
    <I18nProvider>
      <Conversation channel={channel} agents={agents} humans={[]} currentUser={{ id: 'h-1', name: 'chen' }}
        conversation={conversation} draft={draft} onDraftChange={() => {}}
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

describe('quick wake-mentions row', () => {
  it('defaults to collapsed on phones and expands on tap, remembering the choice', async () => {
    stubMatchMedia(true)
    const user = userEvent.setup()
    renderConversation()
    expect(screen.queryByText('@Coder')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Wake agents/ }))
    expect(screen.getByText('@Coder')).toBeInTheDocument()
    expect(localStorage.getItem('agora-quick-mentions-expanded')).toBe('1')
    await user.click(screen.getByRole('button', { name: 'Collapse wake agents' }))
    expect(screen.queryByText('@Coder')).not.toBeInTheDocument()
    expect(localStorage.getItem('agora-quick-mentions-expanded')).toBe('0')
    cleanup()
    localStorage.setItem('agora-quick-mentions-expanded', '1')
    renderConversation()
    expect(screen.getByText('@Coder')).toBeInTheDocument()
  })

  it('auto-expands when the draft contains an @ mention', () => {
    stubMatchMedia(true)
    renderConversation({ draft: '@Coder help' })
    expect(screen.getByText('@Coder')).toBeInTheDocument()
  })

  it('keeps the full row on desktop regardless of the stored mobile choice', () => {
    stubMatchMedia(false)
    localStorage.setItem('agora-quick-mentions-expanded', '0')
    renderConversation()
    expect(screen.getByText('@Coder')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Collapse wake agents' })).not.toBeInTheDocument()
  })
})