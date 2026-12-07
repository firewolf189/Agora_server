import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AdminSettingsView from './AdminSettingsView.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))

const METRICS = {
  week: { start: '2026-12-07', end: '2026-12-13', timezone: 'Asia/Shanghai' },
  totals: { registrations: 2, effective: 1, activated: 1 },
  daily: [{ date: '2026-12-07', registrations: 2, effective: 1, activated: 1 }],
  activeUsers: 1,
  tasks: { created: 2, accepted: 1 },
  retentionW4: { eligible: 0, retained: 0, pending: 2 },
  channels: [{ source: 'direct', registrations: 2, effective: 1, activated: 1 }],
  countries: [{ country: 'CN', registrations: 2 }],
}

describe('AdminSettingsView', () => {
  beforeEach(() => {
    api.mockImplementation(async (url) => {
      if (url.startsWith('/api/admin/metrics')) return METRICS
      if (url === '/api/admin/users') return { users: [] }
      if (url === '/api/admin/docs') return { docs: [], kinds: [] }
      if (url === '/api/admin/releases/status') return {}
      return {}
    })
  })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('keeps the dashboard as the last tab right after document management', () => {
    render(<I18nProvider><AdminSettingsView currentUser={{ id: 'u1', role: 'admin' }} /></I18nProvider>)
    const labels = screen.getAllByRole('tab').map((tab) => tab.textContent)
    expect(labels).toEqual(['用户管理', '文档管理', '运营看板'])
  })

  it('renders the operations dashboard inside the settings tab', async () => {
    render(<I18nProvider><AdminSettingsView currentUser={{ id: 'u1', role: 'admin' }} /></I18nProvider>)
    fireEvent.click(screen.getByRole('tab', { name: '运营看板' }))
    expect(await screen.findByText('direct')).toBeInTheDocument()
    expect(screen.getByText('2026-12-07 → 2026-12-13（Asia/Shanghai）')).toBeInTheDocument()
  })
})
