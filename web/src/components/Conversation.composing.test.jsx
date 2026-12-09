import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'public', name: 'ALL' }

function Harness({ sendMessage, initialDraft = '你好' }) {
  const [draft, setDraft] = useState(initialDraft)
  const conversation = {
    messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
    loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage, resetIdempotencyKey: () => {}, updateRoute: () => {},
  }
  return (
    <I18nProvider>
      <Conversation channel={channel} agents={[]} humans={[]} currentUser={{ id: 'h-1', name: 'chen' }}
        conversation={conversation} draft={draft} onDraftChange={setDraft}
        onOpenThread={() => {}} onSent={() => {}} scrollPositions={{ current: new Map() }}
        mentions={[]} onMentionsChange={() => {}} />
    </I18nProvider>
  )
}

function composer() {
  return screen.getByRole('textbox')
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('Enter handling while an IME is composing', () => {
  it('does not send on Enter during composition (keyCode 229)', () => {
    const sendMessage = vi.fn(async () => null)
    render(<Harness sendMessage={sendMessage} />)
    const input = composer()
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })

  it('does not send on Enter flagged as composing even without composition events', () => {
    const sendMessage = vi.fn(async () => null)
    render(<Harness sendMessage={sendMessage} />)
    fireEvent.keyDown(composer(), { key: 'Enter', isComposing: true })
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('still sends on plain Enter and keeps Shift+Enter as a new line', () => {
    const sendMessage = vi.fn(async () => null)
    render(<Harness sendMessage={sendMessage} />)
    const input = composer()
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(sendMessage).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(sendMessage).toHaveBeenCalledTimes(1)
  })
})
