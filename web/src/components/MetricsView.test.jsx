import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MetricsView from './MetricsView.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))

const METRICS = {
  week: { start: '2026-12-07', end: '2026-12-13', timezone: 'Asia/Shanghai' },
  totals: { registrations: 5, effective: 3, activated: 2 },
  daily: [
    { date: '2026-12-07', registrations: 5, effective: 3, activated: 2 },
  ],
  activeUsers: 4,
  tasks: { created: 7, accepted: 3 },
  retentionW4: { eligible: 1, retained: 1, pending: 2 },
  channels: [{ source: 'utm:zhihu', registrations: 5, effective: 3, activated: 2 }],
  countries: [{ country: 'CN', registrations: 5 }],
}

function renderView() {
  return render(
    <I18nProvider>
      <MetricsView />
    </I18nProvider>,
  )
}

describe('MetricsView', () => {
  beforeEach(() => {
    api.mockResolvedValue(METRICS)
  })
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('renders totals, retention, channel and country tables', async () => {
    renderView()
    expect(await screen.findByText('运营看板')).toBeInTheDocument()
    expect((await screen.findAllByText('有效注册')).length).toBeGreaterThan(0)
    expect(screen.getByText('本周任务创建数').closest('.metrics-card')).toHaveTextContent('7')
    expect(screen.getByText('本周验收通过数').closest('.metrics-card')).toHaveTextContent('3')
    expect(screen.getByText('可评估 1 · 留存 1 · 未满 28 天 2')).toBeInTheDocument()
    expect(screen.getByText('utm:zhihu')).toBeInTheDocument()
    expect(screen.getByText('CN')).toBeInTheDocument()
    expect(screen.getByText('2026-12-07 → 2026-12-13（Asia/Shanghai）')).toBeInTheDocument()
  })

  it('requests the previous week when the week switcher is used', async () => {
    renderView()
    await screen.findByText('utm:zhihu')
    const initialUrl = api.mock.calls[0][0]
    expect(initialUrl).toMatch(/^\/api\/admin\/metrics\?week=\d{4}-\d{2}-\d{2}$/)

    fireEvent.click(screen.getByText('上一周'))
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2))
    const [prevWeek] = api.mock.calls[1][0].match(/week=(\d{4}-\d{2}-\d{2})/).slice(1)
    const delta = Date.parse(initialUrl.match(/week=(\d{4}-\d{2}-\d{2})/)[1]) - Date.parse(prevWeek)
    expect(delta).toBe(7 * 24 * 3600 * 1000)
  })

  it('downloads the CSV export with the auth header', async () => {
    const blob = new Blob(['x'], { type: 'text/csv' })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: async () => blob })
    vi.stubGlobal('fetch', fetchMock)
    URL.createObjectURL = vi.fn(() => 'blob:url')
    URL.revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    renderView()
    await screen.findByText('utm:zhihu')
    fireEvent.click(screen.getByText('导出 CSV'))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(fetchMock.mock.calls[0][0]).toContain('/api/admin/metrics/export.csv?week=')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toMatch(/^Bearer /)
    expect(click).toHaveBeenCalled()
    vi.unstubAllGlobals()
    click.mockRestore()
  })

  it('refetches even when "this week" is already the current week', async () => {
    renderView()
    await screen.findByText('utm:zhihu')
    expect(api).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByText('本周'))
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2))
    expect(api.mock.calls[1][0]).toBe(api.mock.calls[0][0])
    expect(screen.getByText('utm:zhihu')).toBeInTheDocument()
  })

  it('clears the error banner after a successful retry', async () => {
    api.mockRejectedValueOnce(new Error('forbidden')).mockResolvedValue(METRICS)
    renderView()
    expect(await screen.findByText('forbidden')).toBeInTheDocument()

    fireEvent.click(screen.getByText('重试'))
    expect(await screen.findByText('utm:zhihu')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('forbidden')).not.toBeInTheDocument())
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('shows an error banner when the request fails', async () => {
    api.mockRejectedValue(new Error('forbidden'))
    renderView()
    expect(await screen.findByText('forbidden')).toBeInTheDocument()
  })
})
