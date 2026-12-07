import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import RemindersPanel from './RemindersPanel.jsx'

function reminder(overrides = {}) {
  return {
    reminderId: 'rem-1',
    ownerAgentId: 'agent-1',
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

function event(overrides = {}) {
  return {
    eventId: 'ev-1',
    reminderId: 'rem-1',
    eventType: 'scheduled',
    actorType: 'agent',
    actorId: 'agent-1',
    occurredAt: '2026-11-13T08:00:00.000Z',
    nextFireAt: null,
    metadata: null,
    ...overrides,
  }
}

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

function renderPanel(props = {}) {
  return render(
    <I18nProvider>
      <RemindersPanel agentId="agent-1" agentName="worker" {...props} />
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

describe('reminders panel', () => {
  it('lists scheduled reminders by default and switches to all statuses', async () => {
    const canceled = reminder({ reminderId: 'rem-3', title: 'old task', status: 'canceled' })
    const fetchMock = stubApi((url) => ({
      body: {
        reminders: url.includes('all=true')
          ? [reminder(), reminder({ reminderId: 'rem-2', title: 'once task', recurrence: null }), canceled]
          : [reminder(), reminder({ reminderId: 'rem-2', title: 'once task', recurrence: null })],
      },
    }))
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('daily report')).toBeInTheDocument()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/agents/agent-1/reminders?page=1&pageSize=20')
    expect(screen.getByText('every:1h')).toBeInTheDocument()
    expect(screen.getByText('One-shot')).toBeInTheDocument()
    expect(screen.getAllByText('#ALL')).toHaveLength(2)
    expect(screen.getAllByText('scheduled')).toHaveLength(2)

    await user.click(screen.getByRole('button', { name: 'All statuses' }))
    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)[0])).toContain('?all=true'))
    expect(await screen.findByText('old task')).toBeInTheDocument()
    expect(screen.getByText('canceled')).toBeInTheDocument()
    // Canceled rows keep the log toggle but lose snooze/cancel actions.
    expect(screen.getAllByRole('button', { name: 'Cancel reminder' })).toHaveLength(2)
  })

  it('snoozes with preset delaySeconds and reloads the list', async () => {
    const fetchMock = stubApi((url, options) => {
      if (options.method === 'POST') return { body: { reminder: reminder() } }
      return { body: { reminders: [reminder()] } }
    })
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('daily report')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Snooze 1h' }))

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, options]) => options.method === 'POST')
      expect(post?.[0]).toBe('/api/agents/agent-1/reminders/rem-1/snooze')
      expect(JSON.parse(post[1].body)).toEqual({ delaySeconds: 3600 })
    })
    expect(await screen.findByText('Reminder "daily report" was snoozed.')).toBeInTheDocument()
    // Success triggers a reload after the POST.
    await waitFor(() => {
      const last = fetchMock.mock.calls.at(-1)
      expect(last[0]).toBe('/api/agents/agent-1/reminders?page=1&pageSize=20')
    })
  })

  it('cancels only after confirmation and reports the result', async () => {
    const confirmMock = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const fetchMock = stubApi((url, options) => {
      if (options.method === 'DELETE') return { body: { reminder: reminder({ status: 'canceled' }) } }
      return { body: { reminders: [reminder()] } }
    })
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('daily report')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel reminder' }))
    expect(confirmMock).toHaveBeenCalled()
    expect(fetchMock.mock.calls.some(([, options]) => options.method === 'DELETE')).toBe(false)

    confirmMock.mockReturnValue(true)
    await user.click(screen.getByRole('button', { name: 'Cancel reminder' }))
    await waitFor(() => {
      const del = fetchMock.mock.calls.find(([, options]) => options.method === 'DELETE')
      expect(del?.[0]).toBe('/api/agents/agent-1/reminders/rem-1')
    })
    expect(await screen.findByText('Reminder "daily report" was canceled.')).toBeInTheDocument()
  })

  it('turns a 409 conflict into a notice and reloads the latest state', async () => {
    let conflicted = false
    stubApi((url, options) => {
      if (options.method === 'POST') {
        conflicted = true
        return { status: 409, body: { code: 'invalid_reminder_state', message: 'canceled reminders cannot be snoozed' } }
      }
      return { body: { reminders: [conflicted ? reminder({ status: 'canceled' }) : reminder()] } }
    })
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('daily report')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Snooze 15m' }))

    expect(await screen.findByText('The reminder changed on the server; the list was reloaded.')).toBeInTheDocument()
    expect(await screen.findByText('canceled')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel reminder' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('expands the event log newest first with actor labels and metadata', async () => {
    const events = [
      event(),
      event({ eventId: 'ev-2', eventType: 'fired', actorType: 'system', actorId: null, occurredAt: '2026-11-13T09:00:00.000Z', metadata: { missed: 0 } }),
      event({ eventId: 'ev-3', eventType: 'canceled', actorType: 'human', actorId: '12345678-90ab', occurredAt: '2026-11-13T09:10:00.000Z', metadata: { via: 'web' } }),
    ]
    const fetchMock = stubApi((url) => {
      if (url.endsWith('/log')) return { body: { events } }
      return { body: { reminders: [reminder()] } }
    })
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('daily report')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Event log' }))

    expect(fetchMock.mock.calls.some(([url]) => url === '/api/agents/agent-1/reminders/rem-1/log')).toBe(true)
    const rows = await waitFor(() => {
      const items = document.querySelectorAll('.reminder-events li')
      expect(items).toHaveLength(3)
      return items
    })
    expect(rows[0]).toHaveTextContent('event.canceled')
    expect(rows[0]).toHaveTextContent('human 12345678')
    expect(rows[0]).toHaveTextContent('{"via":"web"}')
    expect(rows[1]).toHaveTextContent('event.fired')
    expect(rows[1]).toHaveTextContent('system')
    expect(rows[2]).toHaveTextContent('event.scheduled')
    expect(rows[2]).toHaveTextContent('@worker')

    await user.click(screen.getByRole('button', { name: 'Hide log' }))
    expect(document.querySelectorAll('.reminder-events li')).toHaveLength(0)
  })

  it('shows the empty state and surfaces load errors', async () => {
    stubApi(() => ({ body: { reminders: [] } }))
    const { unmount } = renderPanel()
    expect(await screen.findByText('No reminders')).toBeInTheDocument()
    unmount()

    stubApi(() => ({ status: 404, body: { code: 'agent_not_found', message: 'agent not found' } }))
    renderPanel()
    expect(await screen.findByRole('alert')).toHaveTextContent('agent not found')
    expect(screen.queryByText('No reminders')).not.toBeInTheDocument()
  })
})