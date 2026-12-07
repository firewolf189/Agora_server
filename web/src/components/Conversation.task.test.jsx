import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'public', name: '研发协作' }

function message(overrides = {}) {
  return {
    id: 'm-1',
    seq: 3,
    senderType: 'human',
    senderId: 'h-1',
    senderName: '陈诚',
    content: '请实现碰撞检测',
    channelKind: 'public',
    createdAt: '2026-12-07T02:00:00.000Z',
    ...overrides,
  }
}

function renderConversation({ messages, onConvertTask, onOpenTask }) {
  const conversation = {
    messages, rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
    loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
  }
  return render(
    <I18nProvider>
      <Conversation channel={channel} agents={[]} humans={[]} currentUser={{ id: 'h-1', name: 'chen' }}
        conversation={conversation} draft="" onDraftChange={() => {}}
        onOpenThread={() => {}} onSent={() => {}} scrollPositions={{ current: new Map() }}
        mentions={[]} onMentionsChange={() => {}}
        onConvertTask={onConvertTask} onOpenTask={onOpenTask} />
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

describe('message task projection', () => {
  it('renders the task badge and keeps convert available for the repeat-click prompt', async () => {
    const user = userEvent.setup()
    const onOpenTask = vi.fn()
    const onConvertTask = vi.fn()
    const anchor = message({ task: { taskNumber: 1, title: '碰撞检测', status: 'in_review' } })
    renderConversation({ messages: [anchor], onOpenTask, onConvertTask })

    await user.click(screen.getByRole('button', { name: 'Task #1 · In review' }))
    expect(onOpenTask).toHaveBeenCalledWith(anchor)

    await user.click(screen.getByRole('button', { name: 'Convert to task' }))
    expect(onConvertTask).toHaveBeenCalledWith(anchor)
  })

  it('offers convert without a badge for messages that are not tasks yet', () => {
    const onConvertTask = vi.fn()
    renderConversation({ messages: [message()], onConvertTask })

    expect(screen.queryByRole('button', { name: /^Task #/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Convert to task' })).toBeInTheDocument()
  })

  it('does not offer convert in direct messages', () => {
    renderConversation({ messages: [message({ channelKind: 'dm' })], onConvertTask: vi.fn() })
    expect(screen.queryByRole('button', { name: 'Convert to task' })).not.toBeInTheDocument()
  })
})
