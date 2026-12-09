import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'regular', name: 'ALL' }
const attachmentView = { id: 'att-1', filename: 'design.md', mimeType: 'text/markdown', sizeBytes: 12 }

function jsonResponse(body, status = 201) {
  return {
    ok: status < 400,
    status,
    text: async () => JSON.stringify(body),
    headers: { get: () => 'application/json' },
  }
}

function renderConversation(overrides = {}) {
  const sendMessage = vi.fn().mockResolvedValue({ message: { id: 'm-1', channelId: channel.id }, fanout: [] })
  const conversation = {
    messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {},
    clearError: vi.fn(), loadOlder: vi.fn(), locateMessage: vi.fn(),
    sendMessage, resetIdempotencyKey: vi.fn(), updateRoute: vi.fn(),
    ...overrides.conversation,
  }
  const utils = render(
    <I18nProvider>
      <Conversation
        channel={channel} agents={[]} humans={[]} currentUser={{ id: 'h-1', name: 'chencheng' }}
        conversation={conversation} draft={overrides.draft ?? ''}
        onDraftChange={vi.fn()} onOpenThread={vi.fn()} onSent={vi.fn()}
        scrollPositions={{ current: new Map() }} mentions={[]} onMentionsChange={vi.fn()}
      />
    </I18nProvider>,
  )
  return { ...utils, sendMessage }
}

function pickFiles(files) {
  fireEvent.change(screen.getByTestId('attachment-input'), { target: { files } })
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('composer attachment upload', () => {
  it('uploads a picked file as multipart without a JSON content type and enables send', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(attachmentView))
    vi.stubGlobal('fetch', fetchMock)
    renderConversation()

    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
    pickFiles([new File(['# design doc'], 'design.md', { type: 'text/markdown' })])

    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled())
    expect(fetchMock).toHaveBeenCalledWith('/api/attachments', expect.objectContaining({ method: 'POST' }))
    const options = fetchMock.mock.calls[0][1]
    expect(options.body).toBeInstanceOf(FormData)
    expect(options.headers['Content-Type']).toBeUndefined()
    expect(options.body.get('channelId')).toBe('ch-1')
    expect(screen.getByText('design.md')).toBeInTheDocument()
  })

  it('sends ready attachment ids with the message and clears the chips', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(attachmentView)))
    const user = userEvent.setup()
    const { sendMessage } = renderConversation()
    pickFiles([new File(['# design doc'], 'design.md', { type: 'text/markdown' })])
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled())

    await user.click(screen.getByRole('button', { name: 'Send message' }))
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith('', [], ['att-1']))
    await waitFor(() => expect(screen.queryByText('design.md')).not.toBeInTheDocument())
  })

  it('marks failed uploads and retries them', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ code: 'attachment_too_large', message: 'too big' }, 413))
      .mockResolvedValueOnce(jsonResponse(attachmentView))
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderConversation()
    pickFiles([new File(['x'], 'big.bin', { type: 'application/octet-stream' })])

    await waitFor(() => expect(screen.getByText(/too big/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Retry upload' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled())
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects oversized files and more than five attachments before uploading', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(attachmentView))
    vi.stubGlobal('fetch', fetchMock)
    renderConversation()

    const oversized = new File(['x'], 'huge.bin', { type: 'application/octet-stream' })
    Object.defineProperty(oversized, 'size', { value: 51 * 1024 * 1024 })
    pickFiles([oversized])
    expect(await screen.findByRole('alert')).toHaveTextContent('Files must be 50 MB or smaller')
    expect(fetchMock).not.toHaveBeenCalled()

    pickFiles(Array.from({ length: 6 }, (_, index) =>
      new File(['x'], `f${index}.txt`, { type: 'text/plain' })))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5))
    expect(screen.getByRole('alert')).toHaveTextContent('At most 5 attachments per message')
  })

  it('removes a pending attachment and keeps send disabled without a draft', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(attachmentView)))
    const user = userEvent.setup()
    renderConversation()
    pickFiles([new File(['# design doc'], 'design.md', { type: 'text/markdown' })])
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled())

    await user.click(screen.getByRole('button', { name: 'Remove attachment' }))
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
    expect(screen.queryByText('design.md')).not.toBeInTheDocument()
  })
})

describe('human message bubble', () => {
  const humanMessage = (overrides = {}) => ({
    id: 'm-1', seq: 1, senderType: 'human', senderId: 'h-1', senderName: 'chencheng',
    content: '', createdAt: new Date().toISOString(), channelKind: 'public',
    attachments: [attachmentView], ...overrides,
  })

  it('omits the bubble when the message only carries attachments', () => {
    const { container } = renderConversation({ conversation: { messages: [humanMessage()] } })
    expect(container.querySelector('.message-bubble')).not.toBeInTheDocument()
    expect(screen.getByText('design.md')).toBeInTheDocument()
  })

  it('omits the bubble for whitespace-only content', () => {
    const { container } = renderConversation({ conversation: { messages: [humanMessage({ content: '  \n ' })] } })
    expect(container.querySelector('.message-bubble')).not.toBeInTheDocument()
  })

  it('keeps the bubble when the message has text', () => {
    const { container } = renderConversation({ conversation: { messages: [humanMessage({ content: 'look at this' })] } })
    expect(container.querySelector('.message-bubble')).toBeInTheDocument()
    expect(screen.getByText('look at this')).toBeInTheDocument()
  })

  it('marks own messages as current-user so attachments align right under the avatar', () => {
    const { container } = renderConversation({ conversation: { messages: [humanMessage()] } })
    const article = container.querySelector('article.message')
    expect(article).toHaveClass('current-user')
    expect(article.querySelector('.attachment-list')).toBeInTheDocument()
  })
})