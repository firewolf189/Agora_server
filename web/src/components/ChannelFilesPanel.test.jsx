import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import ChannelFilesPanel from './ChannelFilesPanel.jsx'

const channel = { id: 'channel-1', name: 'ALL', kind: 'public' }
const uploaders = [
  { id: 'agent-1', name: '开发工程师', count: 1 },
  { id: 'agent-2', name: 'planner', count: 1 },
]

function file(overrides = {}) {
  return {
    id: 'file-1',
    filename: 'plan.md',
    mimeType: 'text/markdown',
    sizeBytes: 128,
    createdAt: '2026-11-13T10:00:00.000Z',
    uploaderId: 'agent-1',
    uploaderName: '开发工程师',
    channelId: 'channel-1',
    channelKind: 'public',
    channelName: 'ALL',
    channelShortId: null,
    parentChannelId: null,
    messageId: 'message-1',
    messageSeq: 12,
    messageChannelId: 'channel-1',
    ...overrides,
  }
}

function payload(files, extra = {}) {
  return { files, total: files.length, hasMore: false, uploaders, channel, ...extra }
}

function stubFiles(handler) {
  const fetchMock = vi.fn(async (url) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(handler(String(url))),
  }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function panel(props = {}) {
  return <I18nProvider><ChannelFilesPanel channel={channel} {...props} /></I18nProvider>
}

function renderPanel(props = {}) {
  return render(panel(props))
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('channel files panel', () => {
  it('lists thread deliverables with provenance, preview, download and a jump action', async () => {
    const threadFile = file({
      id: 'file-2',
      filename: 'delivery.md',
      channelId: 'thread-1',
      channelKind: 'thread',
      channelShortId: 'a1b2c3d4',
      parentChannelId: 'channel-1',
      messageId: 'message-9',
      messageSeq: 40,
      messageChannelId: 'thread-1',
    })
    const onLocate = vi.fn()
    const fetchMock = stubFiles(() => payload([file(), threadFile], { total: 2 }))
    const user = userEvent.setup()
    renderPanel({ onLocate })

    expect(await screen.findByText('plan.md')).toBeInTheDocument()
    expect(screen.getByText('delivery.md')).toBeInTheDocument()
    expect(screen.getByText('2 files')).toBeInTheDocument()
    expect(screen.getByText(/Thread a1b2c3d4/)).toBeInTheDocument()
    expect(screen.getByText(/This conversation/)).toBeInTheDocument()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/channels/channel-1/files?limit=50')
    expect(screen.getByRole('link', { name: 'Download delivery.md' })).toHaveAttribute(
      'href', '/api/attachments/file-2',
    )
    expect(screen.getByRole('button', { name: 'Preview delivery.md' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Show original message of delivery.md' }))
    expect(onLocate).toHaveBeenCalledWith(threadFile)
  })

  it('sends the debounced search term as q and replaces the results', async () => {
    const fetchMock = stubFiles((url) => (url.includes('q=report')
      ? payload([file({ id: 'file-3', filename: 'report.md' })])
      : payload([file()])))
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('plan.md')).toBeInTheDocument()
    await user.type(screen.getByRole('searchbox', { name: 'Search files by name' }), 'report')

    await waitFor(() => expect(String(fetchMock.mock.calls.at(-1)[0])).toContain('q=report'))
    expect(await screen.findByText('report.md')).toBeInTheDocument()
    expect(screen.queryByText('plan.md')).not.toBeInTheDocument()
    expect(screen.getByText('1 files')).toBeInTheDocument()
    expect(screen.getByText(/filtered/)).toBeInTheDocument()
  })

  it('filters by file type and by uploader', async () => {
    const fetchMock = stubFiles((url) => {
      if (url.includes('uploaderId=agent-2')) {
        return payload([file({ id: 'file-4', filename: 'other.md', uploaderId: 'agent-2', uploaderName: 'planner' })])
      }
      if (url.includes('type=image')) {
        return payload([file({ id: 'file-5', filename: 'shot.png', mimeType: 'image/png' })])
      }
      return payload([file()])
    })
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('plan.md')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Images' }))
    expect(await screen.findByText('shot.png')).toBeInTheDocument()
    expect(String(fetchMock.mock.calls.at(-1)[0])).toContain('type=image')
    expect(screen.getByRole('button', { name: 'Images' })).toHaveAttribute('aria-pressed', 'true')

    await user.selectOptions(screen.getByRole('combobox', { name: 'Uploaded by' }), 'agent-2')
    expect(await screen.findByText('other.md')).toBeInTheDocument()
    expect(String(fetchMock.mock.calls.at(-1)[0])).toContain('uploaderId=agent-2')
    expect(screen.getByText('planner · 1')).toBeInTheDocument()
  })

  it('pages backwards with a composite cursor and never duplicates a file', async () => {
    const first = file({ id: 'f1', filename: 'a.md', createdAt: '2026-11-13T10:00:00.000Z' })
    const second = file({ id: 'f2', filename: 'b.md', createdAt: '2026-11-13T09:00:00.000Z' })
    const fetchMock = stubFiles((url) => (url.includes('before=')
      // The second page repeats the cursor row on purpose: it must be dropped.
      ? payload([second, first], { total: 2, hasMore: false })
      : payload([first], { total: 2, hasMore: true })))
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('a.md')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Load more files' }))

    expect(await screen.findByText('b.md')).toBeInTheDocument()
    expect(screen.getAllByText('a.md')).toHaveLength(1)
    const last = String(fetchMock.mock.calls.at(-1)[0])
    expect(last).toContain(`before=${encodeURIComponent(first.createdAt)}`)
    expect(last).toContain(`beforeId=${first.id}`)
    expect(screen.queryByRole('button', { name: 'Load more files' })).not.toBeInTheDocument()
  })

  it('shows an empty state and refetches when a files.changed revision arrives', async () => {
    let shared = false
    stubFiles(() => (shared ? payload([file()]) : payload([])))
    const { rerender } = renderPanel({ revision: 0 })

    expect(await screen.findByText('No files shared yet')).toBeInTheDocument()
    expect(screen.getByText('Files shared here and inside its task threads will appear automatically.')).toBeInTheDocument()

    shared = true
    rerender(panel({ revision: 1 }))
    expect(await screen.findByText('plan.md')).toBeInTheDocument()
    expect(screen.queryByText('No files shared yet')).not.toBeInTheDocument()
  })

  it('explains when filters hide every file', async () => {
    stubFiles((url) => (url.includes('q=') ? payload([]) : payload([file()])))
    const user = userEvent.setup()
    renderPanel()

    expect(await screen.findByText('plan.md')).toBeInTheDocument()
    await user.type(screen.getByRole('searchbox', { name: 'Search files by name' }), 'nothing')

    expect(await screen.findByText('No files match these filters.')).toBeInTheDocument()
    expect(screen.getByText('Clear the search or filters to see every file in this conversation.')).toBeInTheDocument()
  })

  it('surfaces a recoverable error from the files endpoint', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ code: 'channel_membership_required', message: 'member is not in this channel' }),
    })))
    renderPanel()

    expect(await screen.findByRole('alert')).toHaveTextContent('member is not in this channel')
    expect(screen.queryByText('No files shared yet')).not.toBeInTheDocument()
  })
})