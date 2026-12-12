import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api.js'
import { copyText } from '../clipboard.js'
import { I18nProvider } from '../i18n.jsx'
import ShareDialog from './ShareDialog.jsx'

vi.mock('../api.js', () => ({ api: vi.fn() }))
vi.mock('../clipboard.js', () => ({ copyText: vi.fn() }))

const channel = { id: 'ch-1', name: '分享频道', kind: 'public' }
const share = {
  id: 'share-1',
  channelId: 'ch-1',
  url: 'http://agora.test/app/share/tok_123',
  createdAt: '2026-12-09T00:00:00Z',
  createdBy: { id: 'h-1', displayName: '群主' },
  canRevoke: true,
}

function renderDialog() {
  return render(
    <I18nProvider>
      <ShareDialog channel={channel} onClose={vi.fn()} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
  vi.mocked(copyText).mockResolvedValue(true)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  localStorage.clear()
})

describe('share dialog', () => {
  it('creates a link, copies it, and stops sharing', async () => {
    api.mockImplementation((path, options = {}) => {
      if (options.method === 'POST') return Promise.resolve({ share })
      if (options.method === 'DELETE') return Promise.resolve({ ok: true })
      return Promise.resolve({ share: null })
    })
    const user = userEvent.setup()
    renderDialog()

    expect(await screen.findByText('This conversation is not shared yet.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Create share link' }))

    const input = await screen.findByLabelText('Read-only link')
    expect(input).toHaveValue(share.url)
    expect(screen.getByText('Shared by 群主')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(copyText).toHaveBeenCalledWith(share.url)
    expect(await screen.findByText('Share link copied.')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Stop sharing' }))
    await waitFor(() => expect(screen.getByText('This conversation is not shared yet.')).toBeInTheDocument())
    expect(api).toHaveBeenCalledWith('/api/channels/ch-1/shares/share-1', { method: 'DELETE' })
  })

  it('shows an existing link and hides stop sharing when the viewer cannot revoke', async () => {
    api.mockResolvedValue({ share: { ...share, canRevoke: false } })
    renderDialog()

    expect(await screen.findByDisplayValue(share.url)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Stop sharing' })).not.toBeInTheDocument()
    expect(screen.getByText('Only the sharer, the channel owner or an admin can stop sharing.')).toBeInTheDocument()
  })
})
