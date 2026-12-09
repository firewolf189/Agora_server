import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import Conversation from './Conversation.jsx'

const channel = { id: 'ch-1', kind: 'public', name: 'ALL' }
const coder = { id: 'coder', name: 'coder', displayName: 'Coder', runtime: 'codex', status: 'active', started: true }
const planner = { id: 'planner', name: 'planner', displayName: 'Planner', runtime: 'claude', status: 'active', started: true }

// draft 受控 + sendMessage 返回真实结果，发送成功才会写入历史。
function StatefulConversation({ agents = [coder], channelOverride = null }) {
  const [draft, setDraft] = useState('')
  const [mentions, setMentions] = useState([])
  const conversation = {
    messages: [], rootMessage: null, hasOlder: false, loading: false, loadingOlder: false,
    sending: false, error: '', fanoutByMessage: {}, clearError: () => {},
    loadOlder: async () => {}, locateMessage: async () => false,
    sendMessage: async () => ({ id: 'm-1' }), resetIdempotencyKey: () => {}, updateRoute: () => {},
  }
  return (
    <I18nProvider>
      <Conversation channel={channelOverride || channel} agents={agents} humans={[]} currentUser={{ id: 'h-1', name: 'chen' }}
        conversation={conversation} draft={draft} onDraftChange={setDraft}
        onOpenThread={() => {}} onSent={() => {}} scrollPositions={{ current: new Map() }}
        mentions={mentions} onMentionsChange={setMentions} />
    </I18nProvider>
  )
}

const composerOf = () => screen.getByRole('textbox', { name: 'Message ALL' })
const activeOption = () => document.querySelector('.mention-menu button.active')

async function send(user, text) {
  await user.type(composerOf(), `${text}{Enter}`)
  await waitFor(() => expect(composerOf()).toHaveValue(''))
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('composer input history navigation', () => {
  it('browses sent messages with arrow keys and restores the in-progress draft', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation />)
    await send(user, 'first')
    await send(user, 'second')
    await user.type(composerOf(), 'wip')
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('second')
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('first')
    // 最旧一条处继续上键停留不动。
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('first')
    await user.type(composerOf(), '{ArrowDown}')
    expect(composerOf()).toHaveValue('second')
    // 翻过最新一条恢复翻阅前的在途草稿。
    await user.type(composerOf(), '{ArrowDown}')
    expect(composerOf()).toHaveValue('wip')
  })

  it('breaks the browsing chain when the recalled text is edited', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation />)
    await send(user, 'hello')
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('hello')
    await user.type(composerOf(), '!')
    expect(composerOf()).toHaveValue('hello!')
    // 编辑后重新上键从最新一条开始，而不是接着旧索引。
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('hello')
  })

  it('dedupes consecutive identical sends', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation />)
    await send(user, 'same')
    await send(user, 'same')
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('same')
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('same')
    await user.type(composerOf(), '{ArrowDown}')
    expect(composerOf()).toHaveValue('')
  })

  it('keeps normal caret movement inside multi-line drafts', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation />)
    await send(user, 'one')
    await user.type(composerOf(), 'a{Shift>}{Enter}{/Shift}b')
    expect(composerOf()).toHaveValue('a\nb')
    // 光标在末行但文本多行：上键不召回历史，值保持不变。
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('a\nb')
    await user.type(composerOf(), '{ArrowDown}')
    expect(composerOf()).toHaveValue('a\nb')
  })

  it('lets the @ suggestion menu win over history while open', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation agents={[coder, planner]} />)
    await send(user, 'hi')
    await user.type(composerOf(), '@')
    await user.type(composerOf(), '{ArrowUp}')
    // 菜单打开：上键环绕到最后一个候选，而不是召回历史。
    expect(activeOption()).toHaveTextContent('@Planner')
    expect(composerOf()).toHaveValue('@')
  })

  it('persists history across reloads and keeps channels isolated', async () => {
    const user = userEvent.setup()
    render(<StatefulConversation />)
    await send(user, 'persisted')
    cleanup()
    render(<StatefulConversation />)
    await user.type(composerOf(), '{ArrowUp}')
    expect(composerOf()).toHaveValue('persisted')
    cleanup()
    // 换频道后历史互不串用。
    render(<StatefulConversation channelOverride={{ id: 'ch-2', kind: 'public', name: 'OTHER' }} />)
    await user.type(screen.getByRole('textbox', { name: 'Message OTHER' }), '{ArrowUp}')
    expect(screen.getByRole('textbox', { name: 'Message OTHER' })).toHaveValue('')
  })
})