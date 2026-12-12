import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'public', name: 'ALL' }
const coder = { id: 'coder', name: 'coder', displayName: 'Coder', runtime: 'codex', status: 'active', started: true }

function renderComposer(sendMessage, initialDraft = '你好') {
  const conversation = {
    messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
    loadOlder: async () => {}, locateMessage: async () => false, markRead: () => {},
    sendMessage, resetIdempotencyKey: () => {}, updateRoute: () => {},
  }
  function StatefulComposer() {
    const [draft, setDraft] = useState(initialDraft)
    return <Conversation channel={channel} agents={[coder]} humans={[]} currentUser={{ id: 'h-1', name: 'chen' }}
      conversation={conversation} draft={draft} onDraftChange={setDraft}
      onOpenThread={() => {}} onSent={() => {}} scrollPositions={{ current: new Map() }}
      mentions={[]} onMentionsChange={() => {}} />
  }
  return render(<I18nProvider><StatefulComposer /></I18nProvider>)
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('composer Enter handling', () => {
  it('does not send while an IME composition confirms with Enter', async () => {
    const sendMessage = vi.fn(async () => ({ message: { id: 'm-1', channelId: 'ch-1', seq: 1 } }))
    renderComposer(sendMessage)
    const textarea = screen.getByRole('textbox', { name: 'Message ALL' })

    fireEvent.keyDown(textarea, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 })
    expect(sendMessage).not.toHaveBeenCalled()

    fireEvent.keyDown(textarea, { key: 'Enter' })
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1))
  })

  it('uses one row on phones, grows with the measured wrap height, and sends from the icon', async () => {
    vi.stubGlobal('matchMedia', (query) => ({
      matches: query === '(max-width: 700px)', addEventListener() {}, removeEventListener() {},
    }))
    vi.stubGlobal('CSS', { supports: () => false })
    const measure = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function () {
      return this instanceof HTMLTextAreaElement ? (this.value.length > 20 ? 66 : 44) : 0
    })
    const sendMessage = vi.fn(async () => ({ message: { id: 'm-1', channelId: 'ch-1', seq: 1 } }))
    renderComposer(sendMessage, '')
    const textarea = screen.getByRole('textbox', { name: 'Message ALL' })
    const send = screen.getByRole('button', { name: 'Send message' })
    expect(textarea.rows).toBe(1)
    expect(send).toBeDisabled()
    expect(send.textContent).toBe('')
    const picker = vi.spyOn(screen.getByTestId('attachment-input'), 'click').mockImplementation(() => {})
    fireEvent.click(screen.getByRole('button', { name: 'Attach files' }))
    expect(picker).toHaveBeenCalledOnce()
    expect(textarea.style.getPropertyValue('--composer-text-height')).toBe('44px')
    const longDraft = '这段没有手动换行的中文长文本应根据输入框宽度自动折行'
    fireEvent.change(textarea, { target: { value: longDraft } })
    expect(textarea.style.getPropertyValue('--composer-text-height')).toBe('66px')
    expect(fireEvent.keyDown(textarea, { key: 'Enter' })).toBe(true)
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.click(send)
    await waitFor(() => expect(textarea).toHaveValue(''))
    expect(sendMessage).toHaveBeenCalledWith(longDraft, [], [])
    expect(textarea.style.getPropertyValue('--composer-text-height')).toBe('44px')
    measure.mockRestore()
  })
})
