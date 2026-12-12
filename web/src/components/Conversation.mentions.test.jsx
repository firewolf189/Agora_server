import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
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
    expect(screen.queryByRole('button', { name: 'Coder' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Wake agents/ }))
    expect(screen.getByRole('button', { name: 'Coder' })).toBeInTheDocument()
    expect(localStorage.getItem('agora-quick-mentions-expanded')).toBe('1')
    await user.click(screen.getByRole('button', { name: 'Collapse wake agents' }))
    expect(screen.queryByRole('button', { name: 'Coder' })).not.toBeInTheDocument()
    expect(localStorage.getItem('agora-quick-mentions-expanded')).toBe('0')
    cleanup()
    localStorage.setItem('agora-quick-mentions-expanded', '1')
    renderConversation()
    expect(screen.getByRole('button', { name: 'Coder' })).toBeInTheDocument()
  })

  it('auto-expands when the draft contains an @ mention', () => {
    stubMatchMedia(true)
    renderConversation({ draft: '@Coder help' })
    expect(screen.getByRole('button', { name: 'Coder' })).toBeInTheDocument()
  })

  it('keeps the full row on desktop regardless of the stored mobile choice', () => {
    stubMatchMedia(false)
    localStorage.setItem('agora-quick-mentions-expanded', '0')
    renderConversation()
    expect(screen.getByRole('button', { name: 'Coder' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Collapse wake agents' })).not.toBeInTheDocument()
  })
})

describe('@ suggestion keyboard navigation', () => {
  const planner = { id: 'planner', name: 'planner', displayName: 'Planner', runtime: 'claude', status: 'active', started: true }

  // draft 受控：键盘导航测试需要真实输入回写，复用同一 conversation 桩。
  function StatefulConversation({ agents }) {
    const [draft, setDraft] = useState('')
    const [mentions, setMentions] = useState([])
    const conversation = {
      messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
      sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
      loadOlder: async () => {}, locateMessage: async () => false,
      sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
    }
    return (
      <I18nProvider>
        <Conversation channel={channel} agents={agents} humans={[]} currentUser={{ id: 'h-1', name: 'chen' }}
          conversation={conversation} draft={draft} onDraftChange={setDraft}
          onOpenThread={() => {}} onSent={() => {}} scrollPositions={{ current: new Map() }}
          mentions={mentions} onMentionsChange={setMentions} />
      </I18nProvider>
    )
  }

  const activeOption = () => document.querySelector('.mention-menu button.active')

  it('moves the highlight with arrow keys and inserts the highlighted agent on Enter', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation agents={[coder, planner]} />)
    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, '@')
    expect(activeOption()).toHaveTextContent('@all')
    await user.type(composer, '{ArrowDown}')
    expect(activeOption()).toHaveTextContent('Coder')
    expect(composer).toHaveAttribute('aria-activedescendant', 'mention-option-1')
    await user.type(composer, '{ArrowDown}')
    expect(activeOption()).toHaveTextContent('Planner')
    await user.type(composer, '{Enter}')
    expect(composer).toHaveValue('@Planner ')
    expect(document.querySelector('.mention-menu')).not.toBeInTheDocument()
  })

  it('wraps around with ArrowUp from the first option and ArrowDown from the last', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation agents={[coder, planner]} />)
    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, '@{ArrowUp}')
    expect(activeOption()).toHaveTextContent('Planner')
    await user.type(composer, '{ArrowDown}')
    expect(activeOption()).toHaveTextContent('@all')
    await user.type(composer, '{Enter}')
    expect(composer).toHaveValue('@all ')
  })

  it('resets the highlight to the first match when the query narrows', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation agents={[coder, planner]} />)
    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, '@{ArrowDown}')
    expect(activeOption()).toHaveTextContent('Coder')
    await user.type(composer, 'P')
    expect(activeOption()).toHaveTextContent('Planner')
    await user.type(composer, '{Enter}')
    expect(composer).toHaveValue('@Planner ')
  })

  it('keeps Enter inserting the first suggestion without navigation and Esc closing the menu', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation agents={[coder, planner]} />)
    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, '@{Enter}')
    expect(composer).toHaveValue('@all ')
    await user.type(composer, '@Cod')
    expect(document.querySelector('.mention-menu')).toBeInTheDocument()
    await user.type(composer, '{Escape}')
    expect(document.querySelector('.mention-menu')).not.toBeInTheDocument()
    expect(composer).toHaveValue('@all @Cod')
  })
})
describe('@ completion includes invited humans', () => {
  const alice = { id: 'h-2', name: 'alice@example.com', displayName: 'Alice' }
  const currentUser = { id: 'h-1', name: 'chen', displayName: 'Chen' }

  function renderWithHumans(humans) {
    const onMentionsChange = vi.fn()
    const conversation = {
      messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
      sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
      loadOlder: async () => {}, locateMessage: async () => false,
      sendMessage: async () => null, resetIdempotencyKey: () => {}, updateRoute: () => {},
    }
    function Harness() {
      const [draft, setDraft] = useState('')
      const [mentions, setMentions] = useState([])
      return (
        <I18nProvider>
          <Conversation channel={channel} agents={[coder]} humans={humans} currentUser={currentUser}
            conversation={conversation} draft={draft} onDraftChange={setDraft}
            onOpenThread={() => {}} onSent={() => {}} scrollPositions={{ current: new Map() }}
            mentions={mentions} onMentionsChange={(next) => { setMentions(next); onMentionsChange(next) }} />
        </I18nProvider>
      )
    }
    render(<Harness />)
    return { onMentionsChange }
  }

  beforeEach(() => {
    stubMatchMedia(false)
  })

  it('lists other humans (not myself) alongside agents when typing @', async () => {
    const user = userEvent.setup()
    renderWithHumans([alice, currentUser])
    await user.type(screen.getByRole('textbox'), '@')
    const menu = document.querySelector('.mention-menu')
    expect(menu).toHaveTextContent('@Alice')
    expect(menu).toHaveTextContent('Human member')
    expect(menu).toHaveTextContent('@Coder')
    expect(menu).not.toHaveTextContent('@Chen')
  })

  it('matches humans by account name prefix as well as display name', async () => {
    const user = userEvent.setup()
    renderWithHumans([alice])
    await user.type(screen.getByRole('textbox'), '@ali')
    expect(document.querySelector('.mention-menu')).toHaveTextContent('@Alice')
  })

  it('inserting a human writes plain text only, keeping structured ids agent-only', async () => {
    const user = userEvent.setup()
    const { onMentionsChange } = renderWithHumans([alice])
    await user.type(screen.getByRole('textbox'), '@')
    await user.click(screen.getByRole('button', { name: /@Alice/ }))
    expect(screen.getByRole('textbox')).toHaveValue('@Alice ')
    expect(onMentionsChange).toHaveBeenLastCalledWith([])
  })

  it('inserting an agent still records its structured id', async () => {
    const user = userEvent.setup()
    const { onMentionsChange } = renderWithHumans([alice])
    await user.type(screen.getByRole('textbox'), '@Cod')
    const menu = document.querySelector('.mention-menu')
    await user.click(within(menu).getByRole('button', { name: /@Coder/ }))
    expect(screen.getByRole('textbox')).toHaveValue('@Coder ')
    expect(onMentionsChange).toHaveBeenLastCalledWith([{ id: 'coder', name: 'Coder' }])
  })
})