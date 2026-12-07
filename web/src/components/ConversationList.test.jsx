import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import ConversationList from './ConversationList.jsx'

const coder = { id: 'coder', name: 'coder', displayName: 'Coder', status: 'active', started: true }
const groups = [
  {
    id: 'general', name: 'ALL', kind: 'public', messageCount: 2,
    lastMessage: { preview: 'hello there', senderName: 'Coder', attachmentCount: 0, at: '2026-01-01T00:00:00Z' },
  },
  { id: 'research', name: 'research', kind: 'public', messageCount: 0, lastMessage: null },
]
const directEntries = [
  {
    agent: coder,
    channel: {
      id: 'dm-coder', kind: 'dm', messageCount: 1,
      lastMessage: { preview: '', senderName: 'Coder', attachmentCount: 1, at: '2026-01-01T00:00:00Z' },
    },
  },
  { agent: { id: 'planner', name: 'planner', displayName: 'Planner' }, channel: null },
]

function renderList(overrides = {}) {
  const props = {
    groups, directEntries,
    onSelect: vi.fn(), onOpenDm: vi.fn(), onCreateChannel: vi.fn(), onCreateAgent: vi.fn(),
    ...overrides,
  }
  render(<I18nProvider><ConversationList {...props} /></I18nProvider>)
  return props
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('mobile conversation list', () => {
  it('shows group entries with preview and count, and opens a conversation on tap', async () => {
    const user = userEvent.setup()
    const props = renderList()
    expect(screen.getByRole('tab', { name: 'Group chats' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Coder: hello there')).toBeInTheDocument()
    await user.click(screen.getByText('ALL'))
    expect(props.onSelect).toHaveBeenCalledWith('general')
  })

  it('switches to direct messages, remembers the segment, and falls back to attachment preview', async () => {
    const user = userEvent.setup()
    const props = renderList()
    await user.click(screen.getByRole('tab', { name: 'Direct messages' }))
    expect(localStorage.getItem('agora-mobile-list-segment')).toBe('dm')
    expect(screen.getByText('@Coder')).toBeInTheDocument()
    expect(screen.getByText('Coder: Attachments')).toBeInTheDocument()
    await user.click(screen.getByText('@Coder'))
    expect(props.onSelect).toHaveBeenCalledWith('dm-coder')
    await user.click(screen.getByText('@Planner'))
    expect(props.onOpenDm).toHaveBeenCalledWith('planner')
    cleanup()
    renderList()
    expect(screen.getByRole('tab', { name: 'Direct messages' })).toHaveAttribute('aria-selected', 'true')
  })

  it('routes the add button to channel creation or agent creation per segment', async () => {
    const user = userEvent.setup()
    const props = renderList()
    await user.click(screen.getByRole('button', { name: 'Add channel' }))
    expect(props.onCreateChannel).toHaveBeenCalled()
    await user.click(screen.getByRole('tab', { name: 'Direct messages' }))
    await user.click(screen.getByRole('button', { name: 'Add agent' }))
    expect(props.onCreateAgent).toHaveBeenCalled()
  })
})