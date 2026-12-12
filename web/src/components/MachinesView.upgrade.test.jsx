import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MachinesView } from './MachinesView.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'
import { upgradeState } from '../machines.js'

vi.mock('../authToken.js', () => ({ withToken: (url) => url }))
vi.mock('../api.js', () => ({ api: vi.fn() }))

class MockEventSource {
  constructor() { this.closed = false }
  addEventListener() {}
  close() { this.closed = true }
}

const base = {
  id: 'm1', name: 'muyao-local', displayName: 'muyao-local', hostname: 'h.local',
  os: 'darwin', runtimes: ['codex'], agentCount: 0, deletable: true,
  online: true, ready: true, status: 'online', isCloud: false,
  installCommand: 'curl ... | bash', attachCommand: 'attach',
}

function renderView(machines) {
  return render(
    <I18nProvider>
      <MachinesView machines={machines} onCreate={vi.fn()} onUpdate={vi.fn()}
        onDelete={vi.fn()} onViewAgents={vi.fn()} onServerEvent={vi.fn()} />
    </I18nProvider>,
  )
}

beforeEach(() => { vi.stubGlobal('EventSource', MockEventSource); api.mockReset() })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('upgradeState', () => {
  it('flags available when a newer release exists, latest when equal', () => {
    expect(upgradeState({ ...base, daemonVersion: '1.0.18-agora.2', latestVersion: '1.1.0' }).available).toBe(true)
    expect(upgradeState({ ...base, daemonVersion: '1.1.0', latestVersion: '1.1.0' }).latest).toBe(true)
    expect(upgradeState({ ...base, isCloud: true, daemonVersion: '1.0', latestVersion: '1.1.0' }).available).toBe(false)
  })
})

describe('MachinesView upgrade reminder', () => {
  it('renders the reminder as a clickable button that dispatches the upgrade', async () => {
    api.mockResolvedValue({ ok: true })
    vi.stubGlobal('confirm', vi.fn(() => true))
    renderView([{ ...base, daemonVersion: '1.0.18-agora.2', latestVersion: '1.1.0' }])
    const button = screen.getByRole('button', { name: /agora-computer 可升级到 1.1.0 版本/ })
    expect(button).toHaveClass('upgrade-alert')
    fireEvent.click(button)
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/computers/m1/upgrade', {
      method: 'POST',
      body: '{}',
    }))
    expect(await screen.findByText('升级已开始，进度将显示在此处。')).toBeInTheDocument()
    // 乐观进度：第一步「下发升级请求」亮起，下载步尚未开始。
    expect(screen.getByText('下发升级请求').closest('li')).toHaveClass('active')
    expect(screen.getByText('下载更新').closest('li')).toHaveClass('pending')
  })

  it('does not dispatch when the confirmation is declined', () => {
    vi.stubGlobal('confirm', vi.fn(() => false))
    renderView([{ ...base, daemonVersion: '1.0.18-agora.2', latestVersion: '1.1.0' }])
    fireEvent.click(screen.getByRole('button', { name: /可升级到 1.1.0/ }))
    expect(api).not.toHaveBeenCalled()
  })

  it('shows a non-actionable alert for offline machines (reminder, not action)', () => {
    renderView([{ ...base, online: false, ready: false, status: 'offline', daemonVersion: '1.0.18-agora.2', latestVersion: '1.1.0' }])
    const alert = screen.getByRole('status')
    expect(alert).toHaveClass('upgrade-alert')
    expect(alert).toHaveTextContent('agora-computer 可升级到 1.1.0 版本')
    expect(screen.queryByRole('button', { name: /可升级到/ })).not.toBeInTheDocument()
  })

  it('shows an up-to-date badge and no alert when already latest', () => {
    renderView([{ ...base, daemonVersion: '1.1.0', latestVersion: '1.1.0' }])
    expect(screen.getByText(/已是最新版本/)).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})

describe('MachinesView upgrade state hydration from server snapshot', () => {
  const stale = { ...base, daemonVersion: '1.1.1', latestVersion: '1.1.4' }

  it('restores in-flight progress as a step list after remount instead of resetting to available', () => {
    const machines = [{ ...stale, upgrade: { phase: 'progress', stage: 'downloading', downloaded: 50, total: 100, startedAt: new Date(Date.now() - 125_000).toISOString() } }]
    renderView(machines)
    expect(screen.getByRole('status')).toHaveTextContent('下载更新')
    expect(screen.getByText('下发升级请求').closest('li')).toHaveClass('done')
    expect(screen.queryByText(/已耗时/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /可升级到/ })).not.toBeInTheDocument()
    cleanup()
    renderView(machines)
    expect(screen.getByRole('status')).toHaveTextContent('下载更新')
  })

  it('restores a failed terminal state with a retry button that dispatches again', async () => {
    api.mockResolvedValue({ ok: true })
    vi.stubGlobal('confirm', vi.fn(() => true))
    renderView([{ ...stale, upgrade: { phase: 'done', ok: false, error: 'upgrade_timeout' } }])
    expect(screen.getByRole('alert')).toHaveTextContent('升级失败: upgrade_timeout')
    expect(screen.getByText('下发升级请求').closest('li')).toHaveClass('failed')
    const retry = screen.getByRole('button', { name: /重试升级到 1.1.4/ })
    fireEvent.click(retry)
    await waitFor(() => expect(api).toHaveBeenCalledWith('/api/computers/m1/upgrade', {
      method: 'POST',
      body: '{}',
    }))
    // 重试乐观置为已下发请求，红字让位。
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('下发升级请求').closest('li')).toHaveClass('active')
  })

  it('shows the failed state without a retry button when the machine is offline', () => {
    renderView([{ ...stale, online: false, ready: false, status: 'offline', upgrade: { phase: 'done', ok: false, error: 'machine_offline' } }])
    expect(screen.getByRole('alert')).toHaveTextContent('升级失败: machine_offline')
    expect(screen.queryByRole('button', { name: /重试升级/ })).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('重试升级到 1.1.4')
  })

  it('retires the failure line once the daemon version catches up (server timeout but client succeeded)', () => {
    renderView([{ ...stale, daemonVersion: '1.1.4', upgrade: { phase: 'done', ok: false, error: 'upgrade_timeout' } }])
    expect(screen.getByText(/已是最新版本/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows success confirmation while the daemon has not reported the new version yet', () => {
    renderView([{ ...stale, upgrade: { phase: 'done', ok: true, newVersion: '1.1.4' } }])
    expect(screen.getByRole('status')).toHaveTextContent('升级成功：1.1.4')
    expect(screen.queryByRole('button', { name: /可升级到/ })).not.toBeInTheDocument()
  })

  it('retires the success line once the daemon reports the new version', () => {
    renderView([{ ...stale, daemonVersion: '1.1.4', upgrade: { phase: 'done', ok: true, newVersion: '1.1.4' } }])
    expect(screen.getByText(/已是最新版本/)).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('re-shows the upgrade button when a newer version is published after a successful upgrade', () => {
    // 刚升到 1.1.4（done/ok 快照 newVersion 追平 daemonVersion），但发布源已放出 1.1.5：
    // 旧的追平成功快照不得提前 return null 压掉按钮，否则机器再也升不到 1.1.5。
    renderView([{ ...base, daemonVersion: '1.1.4', latestVersion: '1.1.5',
      upgrade: { phase: 'done', ok: true, newVersion: '1.1.4' } }])
    const button = screen.getByRole('button', { name: /agora-computer 可升级到 1.1.5 版本/ })
    expect(button).toHaveClass('upgrade-alert')
    expect(screen.queryByText(/升级成功：/)).not.toBeInTheDocument()
  })
})