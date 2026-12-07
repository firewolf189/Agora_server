import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import RemindersView from './RemindersView.jsx'

function reminder(overrides = {}) {
  return {
    reminderId: 'rem-1',
    ownerAgentId: 'agent-1',
    agentName: 'alpha',
    title: 'daily report',
    fireAt: '2026-11-13T09:30:00.000Z',
    firedAt: null,
    createdAt: '2026-11-13T08:00:00.000Z',
    status: 'scheduled',
    msgRef: '#ALL',
    msgPermalink: null,
    recurrence: { kind: 'every', description: 'every:1h' },
    ...overrides,
  }
}

const AGENTS = [
  { id: 'agent-1', name: 'alpha' },
  { id: 'agent-2', name: 'beta' },
]

// handler(url, options) -> { status?, body }
function stubApi(handler) {
  const fetchMock = vi.fn(async (url, options = {}) => {
    const result = handler(String(url), options) || {}
    const status = result.status || 200
    return {
      ok: status < 400,
      status,
      text: async () => JSON.stringify(result.body ?? {}),
    }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function renderView(props = {}) {
  return render(
    <I18nProvider>
      <RemindersView agents={AGENTS} {...props} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('reminders aggregate view', () => {
  it('lists reminders across agents with agent labels and filter options', async () => {
    const fetchMock = stubApi(() => ({
      body: {
        reminders: [
          reminder(),
          reminder({ reminderId: 'rem-2', ownerAgentId: 'agent-2', agentName: 'beta', title: 'weekly sync' }),
        ],
      },
    }))
    renderView()

    expect(await screen.findByText('daily report')).toBeInTheDocument()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/reminders?page=1&pageSize=20')
    expect(screen.getByText('@alpha')).toBeInTheDocument()
    expect(screen.getByText('@beta')).toBeInTheDocument()
    expect(screen.getByText('weekly sync')).toBeInTheDocument()
    const select = screen.getByLabelText('Agent filter')
    expect(select).toHaveValue('')
    expect(screen.getByRole('option', { name: 'All agents' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'alpha' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'beta' })).toBeInTheDocument()
  })

  it('filters by agent and status through query params', async () => {
    const fetchMock = stubApi((url) => ({
      body: {
        reminders: url.includes('agentId=agent-2')
          ? [reminder({ reminderId: 'rem-2', ownerAgentId: 'agent-2', agentName: 'beta', title: 'weekly sync' })]
          : [reminder(), reminder({ reminderId: 'rem-2', ownerAgentId: 'agent-2', agentName: 'beta', title: 'weekly sync' })],
      },
    }))
    const user = userEvent.setup()
    renderView()

    expect(await screen.findByText('daily report')).toBeInTheDocument()
    await user.selectOptions(screen.getByLabelText('Agent filter'), 'agent-2')
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)[0])).toBe('/api/reminders?agentId=agent-2&page=1&pageSize=20'))
    expect(screen.queryByText('daily report')).not.toBeInTheDocument()
    expect(screen.getByText('weekly sync')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'All statuses' }))
    await waitFor(() => {
      const last = String(fetchMock.mock.calls.at(-1)[0])
      expect(last).toContain('all=true')
      expect(last).toContain('agentId=agent-2')
    })
  })

  it('cancels via the owning agent route after confirmation', async () => {
    const confirmMock = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const fetchMock = stubApi((url, options) => {
      if (options.method === 'DELETE') return { body: { reminder: reminder({ status: 'canceled' }) } }
      return {
        body: {
          reminders: [reminder({ reminderId: 'rem-2', ownerAgentId: 'agent-2', agentName: 'beta', title: 'weekly sync' })],
        },
      }
    })
    const user = userEvent.setup()
    renderView()

    expect(await screen.findByText('weekly sync')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel reminder' }))
    expect(confirmMock).toHaveBeenCalled()
    await waitFor(() => {
      const del = fetchMock.mock.calls.find(([, options]) => options.method === 'DELETE')
      expect(del?.[0]).toBe('/api/agents/agent-2/reminders/rem-2')
    })
    expect(await screen.findByText('Reminder "weekly sync" was canceled.')).toBeInTheDocument()
  })

  it('expands the event log with the row agent as actor label', async () => {
    const fetchMock = stubApi((url) => {
      if (url.endsWith('/log')) {
        return {
          body: {
            events: [{
              eventId: 'ev-1', reminderId: 'rem-2', eventType: 'scheduled',
              actorType: 'agent', actorId: 'agent-2',
              occurredAt: '2026-11-13T08:00:00.000Z', nextFireAt: null, metadata: null,
            }],
          },
        }
      }
      return {
        body: { reminders: [reminder({ reminderId: 'rem-2', ownerAgentId: 'agent-2', agentName: 'beta', title: 'weekly sync' })] },
      }
    })
    const user = userEvent.setup()
    renderView()

    expect(await screen.findByText('weekly sync')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Event log' }))
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/agents/agent-2/reminders/rem-2/log')).toBe(true)
    const row = await waitFor(() => {
      const items = document.querySelectorAll('.reminder-events li')
      expect(items).toHaveLength(1)
      return items[0]
    })
    expect(row).toHaveTextContent('@beta')
  })

  it('shows the empty state when the user has no reminders', async () => {
    stubApi(() => ({ body: { reminders: [] } }))
    renderView()
    expect(await screen.findByText('No reminders')).toBeInTheDocument()
  })
})