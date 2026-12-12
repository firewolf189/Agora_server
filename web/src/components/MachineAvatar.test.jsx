import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentsView from './AgentsView.jsx'
import { MachinesView } from './MachinesView.jsx'
import MachineStatusList from './MachineStatusList.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'
import { DEFAULT_AGENT_AVATAR_URL, DEVIX_MACHINE_AVATAR_URL, FAM_MACHINE_AVATAR_URL } from '../avatars.js'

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

  close() { this.closed = true }
}

const base = {
  hostname: 'h.local', os: 'darwin', runtimes: ['codex'],
  online: true, ready: true, status: 'online', agentCount: 0, deletable: false,
}
const machines = [
  { ...base, id: 'local', name: 'local-computer', displayName: '本机', isDefault: true, isCloud: false, serverManaged: false },
  { ...base, id: 'c-devix', name: 'devix-cloud', displayName: 'Devix云Agent', isCloud: true, serverManaged: true },
  { ...base, id: 'c-fam', name: 'fam-cloud', displayName: 'FAM云Agent', isCloud: false, serverManaged: true },
]
const expectedSrcs = [DEFAULT_AGENT_AVATAR_URL, DEVIX_MACHINE_AVATAR_URL, FAM_MACHINE_AVATAR_URL]

function srcs(container, selector) {
  return [...container.querySelectorAll(selector)].map((img) => img.getAttribute('src'))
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

describe('machine avatars', () => {
  it('AgentsView 机器树按类型渲染平台头像', () => {
    const { container } = render(
      <I18nProvider>
        <AgentsView agents={[]} computers={machines} onOpenDm={vi.fn()}
          onRefresh={vi.fn().mockResolvedValue(undefined)} onServerEvent={vi.fn()} />
      </I18nProvider>,
    )
    expect(srcs(container, '.resource-machine-row img.avatar-image')).toEqual(expectedSrcs)
  })

  it('AgentsView 机器详情头展示对应平台头像', async () => {
    const user = userEvent.setup()
    const { container } = render(
      <I18nProvider>
        <AgentsView agents={[]} computers={machines} onOpenDm={vi.fn()}
          onRefresh={vi.fn().mockResolvedValue(undefined)} onServerEvent={vi.fn()} />
      </I18nProvider>,
    )
    await user.click(screen.getByRole('button', { name: /Devix云Agent/ }))
    expect(srcs(container, '.resource-detail-header .resource-identity img.avatar-image')).toEqual([DEVIX_MACHINE_AVATAR_URL])
    await user.click(screen.getByRole('button', { name: /FAM云Agent/ }))
    expect(srcs(container, '.resource-detail-header .resource-identity img.avatar-image')).toEqual([FAM_MACHINE_AVATAR_URL])
  })

  it('MachinesView 卡片头按类型渲染平台头像', () => {
    const { container } = render(
      <I18nProvider>
        <MachinesView machines={machines} onCreate={vi.fn()} onUpdate={vi.fn()} onDelete={vi.fn()}
          onViewAgents={vi.fn()} onServerEvent={vi.fn()} />
      </I18nProvider>,
    )
    expect(srcs(container, '.machine-card > header img.avatar-image')).toEqual(expectedSrcs)
  })

  it('聊天侧栏机器状态行按类型渲染平台头像', () => {
    const { container } = render(
      <I18nProvider>
        <MachineStatusList agents={[]} computers={machines} />
      </I18nProvider>,
    )
    expect(srcs(container, '.machine-status img.avatar-image')).toEqual(expectedSrcs)
  })
})