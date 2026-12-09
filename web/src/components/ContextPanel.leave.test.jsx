import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import ContextPanel from './ContextPanel.jsx'

const owner = { id: 'h-owner', accountId: 'acc-owner', name: 'owner', displayName: 'Owner', role: 'owner' }
const member = { id: 'h-2', accountId: 'acc-2', name: 'muyao', displayName: 'Muyao', role: 'member' }
const channel = { id: 'ch-1', kind: 'public', name: '共享群', ownerId: owner.id }

function stubFetch() {
  const calls = []
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    calls.push({ url, options })
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, channelId: 'ch-1', left: true }) }
  }))
  return calls
}

function renderPanel({ currentUser, channelOverride = channel, onLeftChannel = () => {} }) {
  render(
    <I18nProvider>
      <ContextPanel panel={{ type: 'agents', channelId: channelOverride.id }} channels={[channelOverride]}
        agents={[]} channelAgents={[]} channelHumans={[owner, member]} currentUser={currentUser} computers={[]}
        drafts={{}} onDraftChange={() => {}} mentionsByChannel={{}} onMentionsChange={() => {}}
        onClose={() => {}} onOpenDm={() => {}} onMention={() => {}} onMessage={() => {}}
        onAgentEvent={() => {}} onSent={() => {}} onChannelAgentsChange={() => {}}
        onChannelHumansChange={() => {}} onLeftChannel={onLeftChannel}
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

describe('invited member leave control', () => {
  it('member confirms twice, posts the leave endpoint and notifies the workspace', async () => {
    const user = userEvent.setup()
    const calls = stubFetch()
    const onLeftChannel = vi.fn()
    renderPanel({ currentUser: member, onLeftChannel })

    await user.click(screen.getByRole('button', { name: 'Leave channel' }))
    // 二次确认：先展示后果说明，未确认前不发请求。
    expect(screen.getByText('Leave #共享群? You will stop receiving its messages.')).toBeInTheDocument()
    expect(calls).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Confirm leave' }))
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('/api/channels/ch-1/leave')
    expect(calls[0].options.method).toBe('POST')
    expect(onLeftChannel).toHaveBeenCalledWith('ch-1')
  })

  it('cancel backs out without any request', async () => {
    const user = userEvent.setup()
    const calls = stubFetch()
    renderPanel({ currentUser: member })
    await user.click(screen.getByRole('button', { name: 'Leave channel' }))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(calls).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Leave channel' })).toBeInTheDocument()
  })

  it('owner and system channels get no leave entry (owner_cannot_leave parity)', () => {
    stubFetch()
    renderPanel({ currentUser: owner })
    expect(screen.queryByRole('button', { name: 'Leave channel' })).not.toBeInTheDocument()
    cleanup()
    renderPanel({ currentUser: member, channelOverride: { ...channel, id: 'all', name: 'ALL', system: true } })
    expect(screen.queryByRole('button', { name: 'Leave channel' })).not.toBeInTheDocument()
  })
})