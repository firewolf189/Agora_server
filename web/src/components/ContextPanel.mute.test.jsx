import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import ContextPanel from './ContextPanel.jsx'

const owner = { id: 'h-owner', accountId: 'acc-owner', name: 'owner', displayName: 'Owner', role: 'owner' }
const member = { id: 'h-2', accountId: 'acc-2', name: 'muyao', displayName: 'Muyao', role: 'member', joinedAt: '2026-12-08T00:00:00Z' }
const channel = { id: 'ch-1', kind: 'public', name: '共享群', ownerId: owner.id }

function stubFetch(humansAfter) {
  const calls = []
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    calls.push({ url, options })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, muted: true, humans: humansAfter }) }
  }))
  return calls
}

function renderPanel({ currentUser, humans, calls, channelAgents = [] }) {
  function Harness() {
    const [list, setList] = useState(humans)
    return (
      <I18nProvider>
        <ContextPanel panel={{ type: 'agents', channelId: channel.id }} channels={[channel]}
          agents={[]} channelAgents={channelAgents} channelHumans={list} currentUser={currentUser} computers={[]}
          drafts={{}} onDraftChange={() => {}} mentionsByChannel={{}} onMentionsChange={() => {}}
          onClose={() => {}} onOpenDm={() => {}} onMention={() => {}} onMessage={() => {}}
          onAgentEvent={() => {}} onSent={() => {}} onChannelAgentsChange={() => {}}
          onChannelHumansChange={(channelId, next) => setList(next)}
          scrollPositions={{ current: new Map() }} />
      </I18nProvider>
    )
  }
  render(<Harness />)
  return calls
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('owner-only human mute control', () => {
  it('owner sees Mute on members (not self), toggles via the mute endpoint and shows the Muted badge', async () => {
    const user = userEvent.setup()
    const mutedMember = { ...member, mutedAt: '2026-12-08T01:00:00Z' }
    const calls = stubFetch([owner, mutedMember])
    renderPanel({ currentUser: owner, humans: [owner, member], calls })

    const row = screen.getByText('Muyao').closest('li')
    expect(within(row).queryByRole('button', { name: 'Mute' })).toBeInTheDocument()
    // 群主自己行没有禁言入口。
    const selfRow = screen.getByText('Owner', { selector: 'strong' }).closest('li')
    expect(within(selfRow).queryByRole('button', { name: 'Mute' })).not.toBeInTheDocument()

    await user.click(within(row).getByRole('button', { name: 'Mute' }))
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('/api/channels/ch-1/members/acc-2/mute')
    expect(calls[0].options.method).toBe('POST')
    expect(JSON.parse(calls[0].options.body)).toEqual({ muted: true })
    // 返回的 humans 带 mutedAt：徽章与「解除禁言」按钮出现。
    expect(await within(row).findByText('Muted')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: 'Unmute' })).toBeInTheDocument()
  })

  it('admin keeps Remove but gets no mute control; plain members get neither', () => {
    stubFetch([owner, member])
    renderPanel({ currentUser: { id: 'h-admin', role: 'admin', displayName: 'Admin' }, humans: [owner, member] })
    const row = screen.getByText('Muyao').closest('li')
    expect(within(row).getByRole('button', { name: 'Remove' })).toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Mute' })).not.toBeInTheDocument()
    cleanup()
    renderPanel({ currentUser: { ...member }, humans: [owner, member] })
    const memberRow = screen.getByText('Muyao').closest('li')
    expect(within(memberRow).queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument()
    expect(within(memberRow).queryByRole('button', { name: 'Mute' })).not.toBeInTheDocument()
  })

  it('renders the Muted badge for already-muted members', () => {
    stubFetch([owner, member])
    renderPanel({ currentUser: owner, humans: [owner, { ...member, mutedAt: '2026-12-08T01:00:00Z' }] })
    const row = screen.getByText('Muyao').closest('li')
    expect(within(row).getByText('Muted')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: 'Unmute' })).toBeInTheDocument()
  })
})

describe('agent remove entry is creator-or-owner', () => {
  const ownAgent = {
    id: 'a-mine', name: 'mine', displayName: 'Mine', kind: 'agent', runtime: 'codex',
    status: 'inactive', started: false, creatorId: owner.id,
  }
  const foreignAgent = {
    id: 'a-b1', name: 'b1', displayName: 'b1', kind: 'agent', runtime: 'codex',
    status: 'inactive', started: false, creatorId: 'h-other',
  }

  it('owner sees remove on own agent and can also govern agents created by someone else', () => {
    renderPanel({ currentUser: owner, humans: [owner], channelAgents: [ownAgent, foreignAgent] })
    expect(screen.getByRole('button', { name: 'Remove @Mine from channel' })).toBeInTheDocument()
    // 群主治理：同群他人 Agent 也可移出（服务端 owner_removed 同口径）。
    expect(screen.getByRole('button', { name: 'Remove @b1 from channel' })).toBeInTheDocument()
  })

  it('a member sees remove on the agent they created and not on the owner\'s agent', () => {
    const mineInOthers = { ...foreignAgent, creatorId: 'h-2' }
    renderPanel({ currentUser: { id: 'h-2', name: 'muyao', displayName: 'Muyao', role: 'member' }, humans: [owner], channelAgents: [mineInOthers, ownAgent] })
    expect(screen.getByRole('button', { name: 'Remove @b1 from channel' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove @Mine from channel' })).not.toBeInTheDocument()
  })
})
