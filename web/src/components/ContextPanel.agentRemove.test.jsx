import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import ContextPanel from './ContextPanel.jsx'

const owner = { id: 'h-owner', accountId: 'acc-owner', name: 'owner', displayName: 'Owner', role: 'owner' }
const member = { id: 'h-2', accountId: 'acc-2', name: 'muyao', displayName: 'Muyao', role: 'member' }
const channel = { id: 'ch-1', kind: 'public', name: '共享群', ownerId: owner.id }
// 被邀请成员带入群的 Agent：creatorId 指向成员而非群主。
const foreignAgent = {
  id: 'a-1', name: 'member_agent', displayName: '成员Agent', kind: 'agent', creatorId: member.id,
  runtime: 'codex', model: 'gpt-5-codex', computerId: 'local', status: 'active', started: true,
}

function stubFetch() {
  const calls = []
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    calls.push({ url, options })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, agents: [] }) }
  }))
  return calls
}

function renderPanel({ currentUser }) {
  render(
    <I18nProvider>
      <ContextPanel panel={{ type: 'agents', channelId: channel.id }} channels={[channel]}
        agents={[]} channelAgents={[foreignAgent]} channelHumans={[owner, member]} currentUser={currentUser} computers={[]}
        drafts={{}} onDraftChange={() => {}} mentionsByChannel={{}} onMentionsChange={() => {}}
        onClose={() => {}} onOpenDm={() => {}} onMention={() => {}} onMessage={() => {}}
        onAgentEvent={() => {}} onSent={() => {}} onChannelAgentsChange={() => {}}
        onChannelHumansChange={() => {}}
        scrollPositions={{ current: new Map() }} />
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

describe('channel agent removal gating', () => {
  it('owner can remove an invited member\'s agent via the DELETE endpoint', async () => {
    const user = userEvent.setup()
    const calls = stubFetch()
    renderPanel({ currentUser: owner })
    await user.click(screen.getByRole('button', { name: 'Remove @成员Agent from channel' }))
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('/api/channels/ch-1/members/a-1')
    expect(calls[0].options.method).toBe('DELETE')
  })

  it('creator keeps the removal entry for their own agent', () => {
    stubFetch()
    renderPanel({ currentUser: member })
    expect(screen.getByRole('button', { name: 'Remove @成员Agent from channel' })).toBeInTheDocument()
  })

  it('a plain member who is neither creator nor owner gets no removal entry', () => {
    stubFetch()
    renderPanel({ currentUser: { id: 'h-3', accountId: 'acc-3', name: 'other', displayName: 'Other', role: 'member' } })
    expect(screen.queryByRole('button', { name: 'Remove @成员Agent from channel' })).not.toBeInTheDocument()
  })
})