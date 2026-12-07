import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentsView from './AgentsView.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'
import { versionNewer } from '../machines.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))
vi.mock('../authToken.js', () => ({ withToken: (url) => url }))

class MockEventSource {
  static instances = []

  constructor(url) {
    this.url = url
    this.listeners = new Map()
    this.closed = false
    MockEventSource.instances.push(this)
    queueMicrotask(() => { if (!this.closed) this.onopen?.() })
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || []
    listeners.push(listener)
    this.listeners.set(type, listeners)
  }

  emit(type, data) {
    for (const listener of this.listeners.get(type) || []) listener({ data: JSON.stringify(data) })
  }

  close() { this.closed = true }
}

const machine = {
  id: 'local', serverMachineId: 'server-local', name: 'local-computer', displayName: '本机',
  hostname: 'localhost', os: 'darwin', runtimes: ['codex'],
  daemonVersion: '1.0.18-agora.2', latestVersion: '1.0.18-agora.3',
  readyAt: '2026-01-01T00:00:00Z', lastSeenAt: '2026-01-01T00:00:00Z',
  online: true, ready: true, status: 'online', agentCount: 0, deletable: false,
  isDefault: true, isCloud: false,
}

function renderView(computers = [machine]) {
  return render(
    <I18nProvider>
      <AgentsView agents={[]} computers={computers} onOpenDm={vi.fn()}
        onRefresh={vi.fn().mockResolvedValue(undefined)} onServerEvent={vi.fn()} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  vi.stubGlobal('EventSource', MockEventSource)
  MockEventSource.instances = []
  api.mockReset()
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('versionNewer', () => {
  it('compares agora suffix segments numerically', () => {
    expect(versionNewer('1.0.18-agora.3', '1.0.18-agora.2')).toBe(true)
    expect(versionNewer('1.0.18-agora.2', '1.0.18-agora.2')).toBe(false)
    expect(versionNewer('1.0.18-agora.2', '1.0.18-agora.3')).toBe(false)
    expect(versionNewer('1.1.0', '1.0.99')).toBe(true)
    expect(versionNewer(null, '1.0.0')).toBe(false)
    expect(versionNewer('1.0.0', null)).toBe(false)
  })
})

describe('AgentsView daemon upgrade', () => {
  it('shows the upgrade button only when a newer release is published', () => {
    renderView()
    expect(screen.getByRole('button', { name: '升级到 1.0.18-agora.3' })).toBeInTheDocument()
  })

  it('hides the button when the daemon is already up to date or offline', () => {
    const { unmount } = renderView([{ ...machine, latestVersion: machine.daemonVersion }])
    expect(screen.queryByRole('button', { name: /升级到/ })).not.toBeInTheDocument()
    unmount()
    renderView([{ ...machine, ready: false, online: false, status: 'offline' }])
    expect(screen.queryByRole('button', { name: /升级到/ })).not.toBeInTheDocument()
  })

  it('shows an up-to-date badge when the daemon matches the latest release', () => {
    renderView([{ ...machine, latestVersion: machine.daemonVersion }])
    expect(screen.getByText('已是最新版本')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /升级到/ })).not.toBeInTheDocument()
  })

  it('confirms, posts the upgrade, and renders SSE progress then success', async () => {
    const user = userEvent.setup()
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.mockResolvedValue({ ok: true, computerId: 'local', version: '1.0.18-agora.3' })
    renderView()

    await user.click(screen.getByRole('button', { name: '升级到 1.0.18-agora.3' }))
    expect(confirmSpy).toHaveBeenCalled()
    expect(api).toHaveBeenCalledWith('/api/computers/local/upgrade', {
      method: 'POST',
      body: JSON.stringify({}),
    })
    // 乐观进度：第一步「下发升级请求」亮起。
    expect(await screen.findByText('下发升级请求')).toBeInTheDocument()

    const source = MockEventSource.instances.find((instance) => !instance.closed)
    source.emit('machine.upgrade', {
      machineId: 'local', phase: 'progress', stage: 'downloading',
      version: '1.0.18-agora.3', downloaded: 50, total: 100,
    })
    expect(await screen.findByText(/50% · 0\.0\/0\.0 MB/)).toBeInTheDocument()
    expect(screen.getByText('下载更新').closest('li')).toHaveClass('active')
    source.emit('machine.upgrade', { machineId: 'local', phase: 'progress', stage: 'verifying' })
    expect(await screen.findByText('校验完整性')).toBeInTheDocument()
    expect(screen.getByText('下载更新').closest('li')).toHaveClass('done')

    // done ok 且 daemon 重连后版本刷新（新 computers prop）→ 按钮因版本一致消失。
    source.emit('machine.upgrade', { machineId: 'local', phase: 'done', ok: true, error: null })
    cleanup()
    renderView([{ ...machine, daemonVersion: '1.0.18-agora.3' }])
    expect(screen.queryByRole('button', { name: /升级到/ })).not.toBeInTheDocument()
  })

  it('shows failure with the daemon error and keeps retry available', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.mockResolvedValue({ ok: true })
    renderView()
    await user.click(screen.getByRole('button', { name: '升级到 1.0.18-agora.3' }))
    const source = MockEventSource.instances.find((instance) => !instance.closed)
    source.emit('machine.upgrade', { machineId: 'local', phase: 'done', ok: false, error: 'control_busy' })
    expect(await screen.findByText(/升级失败: control_busy/)).toBeInTheDocument()
    // 失败后按钮仍在，可重试。
    expect(screen.getByRole('button', { name: '升级到 1.0.18-agora.3' })).toBeInTheDocument()
  })

  it('does not post when the confirmation is dismissed', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderView()
    await user.click(screen.getByRole('button', { name: '升级到 1.0.18-agora.3' }))
    expect(api).not.toHaveBeenCalled()
  })

  it('surfaces API errors as the resource error banner', async () => {
    const user = userEvent.setup()
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    api.mockRejectedValue(Object.assign(new Error('machine_offline'), { code: 'machine_offline' }))
    renderView()
    await user.click(screen.getByRole('button', { name: '升级到 1.0.18-agora.3' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('machine_offline'))
  })
})