import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'regular', name: 'ALL' }
const attachmentView = { id: 'att-1', filename: 'clipboard.png', mimeType: 'image/png', sizeBytes: 16 }

function jsonResponse(body, status = 201) {
  return {
    ok: status < 400,
    status,
    text: async () => JSON.stringify(body),
    headers: { get: () => 'application/json' },
  }
}

function renderConversation(kind = 'regular') {
  const sendMessage = vi.fn().mockResolvedValue({ message: { id: 'm-1', channelId: channel.id }, fanout: [] })
  const conversation = {
    messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {},
    clearError: vi.fn(), loadOlder: vi.fn(), locateMessage: vi.fn(),
    sendMessage, resetIdempotencyKey: vi.fn(), updateRoute: vi.fn(),
  }
  const utils = render(
    <I18nProvider>
      <Conversation
        channel={{ ...channel, kind, name: kind === 'dm' ? 'coder' : 'ALL' }} agents={[]} humans={[]}
        currentUser={{ id: 'h-1', name: 'chencheng' }} conversation={conversation} draft=""
        onDraftChange={vi.fn()} onOpenThread={vi.fn()} onSent={vi.fn()}
        scrollPositions={{ current: new Map() }} mentions={[]} onMentionsChange={vi.fn()}
      />
    </I18nProvider>,
  )
  return { ...utils, sendMessage }
}

// 构造一个与浏览器 ClipboardEvent.clipboardData 同形的对象（jsdom 不带系统剪贴板）。
function paste(composer, { files = [], items = [] } = {}) {
  const event = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'clipboardData', { value: { files, items } })
  fireEvent(composer, event)
  return event
}

function imageFile(name = 'clipboard.png', type = 'image/png') {
  return new File(['png-bytes'], name, { type })
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('composer paste screenshot', () => {
  it('uploads a pasted screenshot and enables send', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(attachmentView))
    vi.stubGlobal('fetch', fetchMock)
    renderConversation()

    const composer = screen.getByRole('textbox')
    const event = paste(composer, { files: [imageFile()] })

    expect(event.defaultPrevented).toBe(true)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send message' })).toBeEnabled())
    expect(fetchMock).toHaveBeenCalledWith('/api/attachments', expect.objectContaining({ method: 'POST' }))
    expect(fetchMock.mock.calls[0][1].body.get('file')).toBeInstanceOf(File)
    expect(screen.getByText('clipboard.png')).toBeInTheDocument()
  })

  it('leaves plain-text paste untouched and uploads nothing', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    renderConversation()

    const event = paste(screen.getByRole('textbox'), {
      items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
    })

    expect(event.defaultPrevented).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled()
  })

  it('uploads several images pasted at once and names nameless clipboard files', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(attachmentView))
    vi.stubGlobal('fetch', fetchMock)
    renderConversation()

    const nameless = new File(['x'], '', { type: 'image/jpeg' })
    const event = paste(screen.getByRole('textbox'), {
      items: [
        { kind: 'file', type: 'image/png', getAsFile: () => imageFile('one.png') },
        { kind: 'file', type: 'image/jpeg', getAsFile: () => nameless },
      ],
    })

    expect(event.defaultPrevented).toBe(true)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    const names = fetchMock.mock.calls.map((call) => call[1].body.get('file').name)
    expect(names[0]).toBe('one.png')
    expect(names[1]).toMatch(/^screenshot-\d+-2\.jpg$/)
  })

  it('works in a DM conversation too', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(attachmentView))
    vi.stubGlobal('fetch', fetchMock)
    renderConversation('dm')

    paste(screen.getByRole('textbox'), { files: [imageFile('dm-shot.png')] })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(screen.getByText('dm-shot.png')).toBeInTheDocument()
  })
})
