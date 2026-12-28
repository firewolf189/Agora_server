import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.jsx'
import { api } from './api.js'
import { agentPresence } from './presence.js'

vi.mock('./api.js', () => ({ api: vi.fn() }))

// IconSelect 渲染的是 role=combobox 的自定义下拉，`selectOptions` 不再适用。
// 统一走"点开 → 点选 option"的交互，测试可读性和 buc 保持一致。
async function chooseRuntime(user, label, scope = screen) {
  await user.click(scope.getByRole('combobox', { name: 'Runtime' }))
  await user.click(scope.getByRole('option', { name: label }))
}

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

  close() {
    this.closed = true
  }
}

const general = {
  id: 'general', name: 'ALL', kind: 'public', type: 'channel', target: '#ALL',
  description: 'All active agents', messageCount: 1, seq: 1, parentChannelId: null, peer: null,
  system: true, editable: false,
}
const coderDm = {
  id: 'dm-coder', name: 'coder', kind: 'dm', type: 'dm', target: 'dm:@coder',
  messageCount: 0, seq: 0, parentChannelId: null, peer: { id: 'coder', name: 'coder', displayName: 'Coder' },
}
const thread = {
  id: 'thread-1', name: 'abc', kind: 'thread', type: 'thread', target: 'thread:abc',
  messageCount: 1, seq: 1, shortId: 'abc', parentChannelId: 'general', rootMessageId: 'message-1', peer: null,
}
const coder = {
  id: 'coder', name: 'coder', displayName: 'Coder', kind: 'agent', runtime: 'codex', model: 'gpt-test',
  creatorId: 'human',
  computerId: 'local', computerName: 'local-computer', status: 'active', started: true,
  description: '负责代码实现、验证和技术说明。',
  pending: 0, sends: 0, lastSeenSeq: 0, sessionId: 'session-coder', activity: null,
}
const planner = {
  ...coder, id: 'planner', name: 'planner', displayName: 'Planner', runtime: 'pi', model: 'deepseek-test',
  status: 'inactive', started: false, sessionId: null,
}
const localComputer = {
  id: 'local', serverMachineId: 'server-local', name: 'local-computer', hostname: 'localhost', os: 'darwin',
  runtimes: ['codex', 'pi'], daemonVersion: '1.0.0', readyAt: '2026-01-01T00:00:00Z',
  lastSeenAt: '2026-01-01T00:00:00Z', online: true, ready: true, status: 'online', agentCount: 2,
  attachCommand: 'agora-computer attach /demo --name local-computer', deletable: false,
  installCommand: 'curl -fsSL http://localhost:8787/api/computers/local/install.sh | bash',
  installScriptUrl: 'http://localhost:8787/api/computers/local/install.sh',
}

const threadFile = {
  id: 'file-thread', filename: 'delivery.md', mimeType: 'text/markdown', sizeBytes: 42,
  createdAt: '2026-01-01T00:00:00Z', uploaderId: 'coder', uploaderName: 'Coder',
  channelId: 'thread-1', channelKind: 'thread', channelName: 'abc', channelShortId: 'abc',
  parentChannelId: 'general', messageId: 'reply-1', messageSeq: 1, messageChannelId: 'thread-1',
}
const channelFile = {
  ...threadFile, id: 'file-channel', filename: 'notice.md', channelId: 'general', channelKind: 'public',
  channelName: 'ALL', channelShortId: null, parentChannelId: null,
  messageId: 'message-1', messageSeq: 1, messageChannelId: 'general',
}

function humanMessage(id, channelId, content, seq = 1) {
  return {
    id, channelId, channelKind: channelId === 'thread-1' ? 'thread' : channelId.startsWith('dm-') ? 'dm' : 'public',
    senderId: 'human', senderType: 'human', senderName: 'Human', content, seq,
    createdAt: '2026-01-01T00:00:00Z', threadId: null, replyCount: 0,
  }
}

function createBackend() {
  const state = {
    channels: [general, coderDm],
    agents: [coder, planner].map((agent) => ({ ...agent })),
    computers: [{ ...localComputer, runtimes: [...localComputer.runtimes] }],
    channelMembers: new Map([
      ['general', ['coder', 'planner']],
      ['dm-coder', ['coder']],
      ['thread-1', ['coder']],
    ]),
    messages: new Map([
      ['general', [humanMessage('message-1', 'general', 'Hello channel')]],
      ['dm-coder', []],
      ['thread-1', [{ ...humanMessage('reply-1', 'thread-1', 'Thread reply'), senderId: 'coder', senderType: 'agent', senderName: 'Coder' }]],
    ]),
    failAgentCreate: false,
    lastMentionIds: null,
    files: [],
    truncateHistory: false,
  }

  function channelById(id) {
    return state.channels.find((channel) => channel.id === id)
  }

  function fileTypeOf(file) {
    if (file.mimeType.startsWith('image/')) return 'image'
    if (file.mimeType.startsWith('text/') || file.mimeType === 'application/pdf') return 'document'
    return 'other'
  }

  function scopedFiles(channelId) {
    return state.files.filter((file) => file.channelId === channelId
      || (file.channelKind === 'thread' && file.parentChannelId === channelId))
  }

  function ensureDm(agent) {
    const id = `dm-${agent.name}`
    let channel = channelById(id)
    if (!channel) {
      channel = {
        ...coderDm, id, name: agent.name, target: `dm:@${agent.name}`,
        peer: { id: agent.id, name: agent.name, displayName: agent.displayName },
      }
      state.channels.push(channel)
      state.messages.set(id, [])
    }
    return channel
  }

  async function handle(path, options = {}) {
    const method = options.method || 'GET'
    const pathname = path.split('?')[0]
    const body = options.body ? JSON.parse(options.body) : {}
    if (pathname === '/api/channels' && method === 'GET') {
      return {
        channels: state.channels.map((channel) => ({ ...channel, fileCount: scopedFiles(channel.id).length })),
      }
    }
    if (pathname === '/api/auth/me') return { user: { id: 'human', name: 'chencheng', displayName: 'chencheng' } }
    if (pathname === '/api/agents' && method === 'GET') return { agents: state.agents }
    if (pathname === '/api/computers' && method === 'GET') {
      // 与真实 computerResourceView 对齐：deletable 由服务端推导，非静态 fixture
      return {
        computers: state.computers.map((computer) => ({
          ...computer,
          deletable: computer.id !== 'local' && (computer.agentCount || 0) === 0,
        })),
      }
    }
    if (pathname === '/api/channels' && method === 'POST') {
      const name = body.name.trim().replace(/^#+/, '').toLowerCase()
      const channel = {
        ...general, id: `channel-${name}`, name, target: `#${name}`, description: body.description || '',
        messageCount: 0, seq: 0, system: false, editable: true,
      }
      state.channels.push(channel)
      state.channelMembers.set(channel.id, [...(body.agentIds || [])])
      state.messages.set(channel.id, [])
      return { channel }
    }

    const channelResource = pathname.match(/^\/api\/channels\/([^/]+)$/)
    if (channelResource && method === 'PATCH') {
      const channel = channelById(decodeURIComponent(channelResource[1]))
      Object.assign(channel, { name: body.name, target: `#${body.name}`, description: body.description || '' })
      state.channelMembers.set(channel.id, [...(body.agentIds || [])])
      return {
        channel,
        agents: state.agents.filter((agent) => body.agentIds.includes(agent.id)),
      }
    }
    if (channelResource && method === 'DELETE') {
      const channel = channelById(decodeURIComponent(channelResource[1]))
      state.channels = state.channels.filter((item) => item.id !== channel.id)
      return { ok: true, channel }
    }

    const members = pathname.match(/^\/api\/channels\/([^/]+)\/members$/)
    if (members && (method === 'GET' || method === 'POST')) {
      const channelId = decodeURIComponent(members[1])
      if (method === 'POST' && !state.channelMembers.get(channelId).includes(body.agentId)) {
        state.channelMembers.get(channelId).push(body.agentId)
      }
      const memberIds = state.channelMembers.get(channelId) || []
      return { agents: state.agents.filter((agent) => memberIds.includes(agent.id)) }
    }

    const removeMember = pathname.match(/^\/api\/channels\/([^/]+)\/members\/([^/]+)$/)
    if (removeMember && method === 'DELETE') {
      const channelId = decodeURIComponent(removeMember[1])
      const memberIds = state.channelMembers.get(channelId).filter((id) => id !== decodeURIComponent(removeMember[2]))
      state.channelMembers.set(channelId, memberIds)
      return { agents: state.agents.filter((agent) => memberIds.includes(agent.id)) }
    }

    const channelFiles = pathname.match(/^\/api\/channels\/([^/]+)\/files$/)
    if (channelFiles && method === 'GET') {
      const channelId = decodeURIComponent(channelFiles[1])
      const query = new URLSearchParams(path.split('?')[1] || '')
      const term = (query.get('q') || '').toLowerCase()
      const type = query.get('type')
      const uploaderId = query.get('uploaderId')
      const scoped = scopedFiles(channelId)
      const files = scoped.filter((file) => (!term || file.filename.toLowerCase().includes(term))
        && (!type || type === 'all' || fileTypeOf(file) === type)
        && (!uploaderId || file.uploaderId === uploaderId))
      const uploaders = [...new Set(scoped.map((file) => file.uploaderId))].map((id) => {
        const owned = scoped.filter((file) => file.uploaderId === id)
        return { id, name: owned[0].uploaderName, count: owned.length }
      })
      return { files, total: files.length, hasMore: false, uploaders, channel: channelById(channelId) }
    }

    const messages = pathname.match(/^\/api\/channels\/([^/]+)\/messages$/)
    if (messages && method === 'GET') {
      const channelId = decodeURIComponent(messages[1])
      const query = new URLSearchParams(path.split('?')[1] || '')
      const around = Number(query.get('around')) || null
      const all = state.messages.get(channelId) || []
      const truncated = state.truncateHistory && !around
      return {
        messages: truncated ? all.filter((message) => message.seq > 1) : all,
        channel: channelById(channelId),
        rootMessage: channelId === 'thread-1' ? state.messages.get('general')[0] : null,
        has_older: truncated, has_more: false,
      }
    }
    if (messages && method === 'POST') {
      const channelId = decodeURIComponent(messages[1])
      state.lastMentionIds = body.mentionIds
      const message = { ...humanMessage('message-2', channelId, body.content, 2), mentionIds: body.mentionIds }
      const summary = { ...humanMessage('summary-1', channelId, 'Thread: @Coder hello', 3), threadId: 'thread-1', replyCount: 1 }
      if (!channelById('thread-1')) state.channels.push(thread)
      return { message, thread, summary, fanout: [{ agentId: 'coder', agentName: 'Coder', state: 'acked' }] }
    }

    const openThread = pathname.match(/^\/api\/messages\/([^/]+)\/thread$/)
    if (openThread && method === 'POST') {
      if (!channelById('thread-1')) state.channels.push(thread)
      const rootMessage = { ...state.messages.get('general')[0], threadId: 'thread-1', replyCount: 1 }
      state.messages.set('general', [rootMessage])
      return { thread, rootMessage }
    }

    const models = pathname.match(/^\/api\/computers\/([^/]+)\/runtimes\/([^/]+)\/models$/)
    if (models && method === 'GET') {
      const runtime = decodeURIComponent(models[2])
      const id = runtime === 'pi' ? 'deepseek/deepseek-test' : 'openai/gpt-test'
      return {
        outcome: { kind: 'live' },
        default: id,
        models: [{ id, label: id, verified: 'launchable', launchable: true }],
      }
    }

    const dm = pathname.match(/^\/api\/agents\/([^/]+)\/dm$/)
    if (dm && method === 'POST') {
      const agent = state.agents.find((item) => item.id === dm[1])
      return { channel: ensureDm(agent) }
    }

    if (pathname === '/api/computers' && method === 'POST') {
      const computer = {
        ...localComputer, id: 'machine-2', serverMachineId: 'server-machine-2', name: body.name,
        hostname: null, os: null, runtimes: [], daemonVersion: null, readyAt: null, lastSeenAt: null,
        online: false, ready: false, status: 'waiting_attach', agentCount: 0, deletable: true,
        attachCommand: `agora-computer attach /demo --server-url http://localhost:8787 --name ${body.name}`,
        installCommand: 'curl -fsSL http://localhost:8787/api/computers/machine-2/install.sh | bash',
        installScriptUrl: 'http://localhost:8787/api/computers/machine-2/install.sh',
      }
      state.computers.push(computer)
      return {
        computer,
        attach: {
          command: computer.attachCommand,
          startCommand: 'agora-computer start',
          loginCommand: 'agora-computer login --server-url http://localhost:8787',
          installCommand: computer.installCommand,
          installScriptUrl: computer.installScriptUrl,
        },
      }
    }

    const computerResource = pathname.match(/^\/api\/computers\/([^/]+)$/)
    if (computerResource && method === 'PATCH') {
      const computer = state.computers.find((item) => item.id === decodeURIComponent(computerResource[1]))
      Object.assign(computer, {
        name: body.name || computer.name,
        displayName: body.displayName || computer.displayName || computer.name,
        attachCommand: `agora-computer attach /demo --name ${body.name || computer.name}`,
        installCommand: `curl -fsSL http://localhost:8787/api/computers/${computer.id}/install.sh | bash`,
        installScriptUrl: `http://localhost:8787/api/computers/${computer.id}/install.sh`,
      })
      return { computer }
    }
    if (computerResource && method === 'DELETE') {
      const id = decodeURIComponent(computerResource[1])
      state.computers = state.computers.filter((item) => item.id !== id)
      return { ok: true, deleted: true, credentialsRevoked: true, computerId: id }
    }

    if (pathname === '/api/agents' && method === 'POST') {
      if (state.failAgentCreate) {
        if (state.failAgentCreate instanceof Error) throw state.failAgentCreate
        throw new Error('agent name is already in use')
      }
      const computer = state.computers.find((item) => item.id === body.computerId)
      const agent = {
        ...coder, id: 'reviewer', name: body.name, displayName: body.displayName || body.name,
        description: body.description, runtime: body.runtime, model: body.model,
        computerId: computer.id, computerName: computer.name,
        status: 'inactive', started: false, sessionId: null,
      }
      state.agents.push(agent)
      state.channelMembers.get('general').push(agent.id)
      return { agent, startResult: { sent: 0, agents: [agent.name], results: [{ agentId: agent.id, sent: false }] } }
    }

    const agentResource = pathname.match(/^\/api\/agents\/([^/]+)$/)
    if (agentResource && method === 'PATCH') {
      const agent = state.agents.find((item) => item.id === decodeURIComponent(agentResource[1]))
      const computer = state.computers.find((item) => item.id === body.computerId)
      const configurationChanged = agent.description !== body.description
        || agent.computerId !== body.computerId || agent.runtime !== body.runtime || agent.model !== body.model
      Object.assign(agent, {
        displayName: body.displayName, description: body.description, computerId: body.computerId,
        computerName: computer.name, runtime: body.runtime, model: body.model,
      })
      return {
        ok: true,
        configSaved: true,
        agent,
        restartRequired: !body.restart && configurationChanged,
      }
    }
    if (agentResource && method === 'DELETE') {
      const agent = state.agents.find((item) => item.id === decodeURIComponent(agentResource[1]))
      state.agents = state.agents.filter((item) => item.id !== agent.id)
      for (const [channelId, memberIds] of state.channelMembers) {
        state.channelMembers.set(channelId, memberIds.filter((id) => id !== agent.id))
      }
      return { ok: true, agent }
    }

    const control = pathname.match(/^\/api\/agents\/([^/]+)\/(start|stop)$/)
    if (control && method === 'POST') {
      const agent = state.agents.find((item) => item.id === control[1])
      agent.started = control[2] === 'start'
      agent.status = agent.started ? 'active' : 'inactive'
      return { ok: true, sent: true, agent }
    }
    throw new Error(`Unexpected ${method} ${path}`)
  }

  return { state, handle }
}

async function renderWorkspace(backend = createBackend()) {
  vi.mocked(api).mockImplementation(backend.handle)
  const user = userEvent.setup()
  render(<App />)
  await screen.findByRole('heading', { name: '#ALL' })
  await screen.findAllByRole('button', { name: 'Reply' })
  // Sidebar sections start collapsed; open them so harness flows can navigate.
  await user.click(screen.getByRole('button', { name: /^Channels \d+/ }))
  await user.click(screen.getByRole('button', { name: /^Direct messages \d+/ }))
  return { user, backend }
}

beforeEach(() => {
  MockEventSource.instances = []
  localStorage.setItem('agora-language', 'en')
  vi.stubGlobal('EventSource', MockEventSource)
  vi.stubGlobal('confirm', vi.fn(() => true))
  vi.stubGlobal('requestAnimationFrame', (callback) => { callback(0); return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => {})
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('chat workspace', () => {
  it('starts every sidebar section collapsed with the count up front and remembers toggles', async () => {
    const backend = createBackend()
    vi.mocked(api).mockImplementation(backend.handle)
    const user = userEvent.setup()
    render(<App />)
    await screen.findByRole('heading', { name: '#ALL' })
    const channelsToggle = screen.getByRole('button', { name: /^Channels \d+/ })
    const directToggle = screen.getByRole('button', { name: /^Direct messages \d+/ })
    const machinesToggle = screen.getByRole('button', { name: /^Machines \d+\/\d+/ })
    for (const toggle of [channelsToggle, directToggle, machinesToggle]) {
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
    }
    expect(channelsToggle).toHaveTextContent(/^Channels \d+$/)
    expect(screen.queryByRole('navigation', { name: 'Channels' })).not.toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Direct messages' })).not.toBeInTheDocument()

    await user.click(channelsToggle)
    expect(channelsToggle).toHaveAttribute('aria-expanded', 'true')
    expect(localStorage.getItem('agora-sidebar-channels')).toBe('1')
    expect(within(screen.getByRole('navigation', { name: 'Channels' })).getByText('ALL')).toBeInTheDocument()
    await user.click(channelsToggle)
    expect(screen.queryByRole('navigation', { name: 'Channels' })).not.toBeInTheDocument()
    expect(localStorage.getItem('agora-sidebar-channels')).toBe('0')
  })

  it('keeps threads out of the sidebar and isolates main and thread drafts', async () => {
    const { user } = await renderWorkspace()
    expect(within(screen.getByRole('navigation', { name: 'Channels' })).getByText('ALL')).toBeInTheDocument()
    expect(within(screen.getByRole('navigation', { name: 'Channels' })).queryByText('abc')).not.toBeInTheDocument()
    expect(within(screen.getByRole('navigation', { name: 'Direct messages' })).getByText('Coder')).toBeInTheDocument()
    expect(within(screen.getByRole('navigation', { name: 'Direct messages' })).getByText('Planner')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Reply' }))
    const panel = await screen.findByRole('complementary', { name: 'Thread abc' })
    const mainComposer = screen.getByRole('textbox', { name: 'Message ALL' })
    const threadComposer = await within(panel).findByRole('textbox', { name: 'Message abc' })
    await user.type(mainComposer, 'parent draft')
    await user.type(threadComposer, 'thread draft')
    expect(mainComposer).toHaveValue('parent draft')
    expect(threadComposer).toHaveValue('thread draft')
    expect(screen.getByRole('heading', { name: '#ALL' })).toBeInTheDocument()
  })

  it('opens a direct message for an agent without an existing conversation', async () => {
    const { user, backend } = await renderWorkspace()
    const directNavigation = screen.getByRole('navigation', { name: 'Direct messages' })
    await user.click(within(directNavigation).getByText('Planner'))

    expect(await screen.findByRole('heading', { name: 'Planner' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message Planner' })).toBeInTheDocument()
    expect(backend.state.channels.some((channel) => channel.id === 'dm-planner')).toBe(true)
  })

  it('creates channels with descriptions and explicit agents without changing #ALL', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: 'Add channel' }))
    const dialog = await screen.findByRole('dialog', { name: 'Create channel' })
    await user.type(screen.getByLabelText('Channel name'), '测试2群')
    await user.type(screen.getByLabelText(/Description/), '负责第二群的协作范围')
    await user.click(screen.getByLabelText('@Planner'))
    await user.click(within(dialog).getByRole('button', { name: 'Create channel' }))

    expect(await screen.findByRole('heading', { name: '#测试2群' })).toBeInTheDocument()
    expect(screen.getByText('负责第二群的协作范围')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Agents 1' }))
    const panel = await screen.findByRole('complementary', { name: 'Channel agents' })
    expect(within(panel).getByText('Planner')).toBeInTheDocument()
    expect(within(panel).queryByText('Coder')).not.toBeInTheDocument()
    expect(within(panel).getByText('Only agents you created can be added.')).toBeInTheDocument()

    await user.selectOptions(screen.getByLabelText('Agent to add'), 'coder')
    await user.click(screen.getByRole('button', { name: 'Add to channel' }))
    expect(await within(panel).findByText('Coder')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Remove @Planner from channel' }))
    await waitFor(() => expect(within(panel).queryByText('Planner')).not.toBeInTheDocument())
    expect(within(panel).getByText('Coder')).toBeInTheDocument()

    await user.click(within(screen.getByRole('navigation', { name: 'Channels' })).getByText('ALL'))
    expect(await screen.findByRole('button', { name: 'Agents 2' })).toBeInTheDocument()
    expect(backend.state.channelMembers.get('general')).toEqual(['coder', 'planner'])
    expect(backend.state.channelMembers.get('channel-测试2群')).toEqual(['coder'])
  })

  it('protects #ALL membership and shows display names in DM details', async () => {
    const { user } = await renderWorkspace()
    expect(screen.queryByRole('button', { name: 'Channel settings' })).not.toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Agents 2' }))
    const membersPanel = await screen.findByRole('complementary', { name: 'Channel agents' })
    expect(within(membersPanel).getByText('Coder')).toBeInTheDocument()
    expect(within(membersPanel).getByText('Planner')).toBeInTheDocument()
    expect(within(membersPanel).getByText(/#ALL includes every active agent/)).toBeInTheDocument()
    expect(within(membersPanel).queryByLabelText('Agent to add')).not.toBeInTheDocument()
    expect(within(membersPanel).queryByRole('button', { name: /Remove .* from channel/ })).not.toBeInTheDocument()
    await user.click(within(membersPanel).getAllByRole('button', { name: 'Direct message' })[0])

    expect(await screen.findByRole('heading', { name: 'Coder' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Agent details' }))
    const detailPanel = await screen.findByRole('complementary', { name: 'Agent details' })
    expect(within(detailPanel).getByText('Coder')).toBeInTheDocument()
    expect(within(detailPanel).getByText('负责代码实现、验证和技术说明。')).toBeInTheDocument()
    expect(within(detailPanel).getAllByText('Codex')).toHaveLength(1)
    expect(within(detailPanel).getByText('gpt-test')).toBeInTheDocument()
    expect(within(detailPanel).getByText('local-computer')).toBeInTheDocument()
  })

  it('autocompletes Unicode display names containing spaces', async () => {
    const backend = createBackend()
    backend.state.agents.push({ ...planner, id: 'unicode-agent', name: '测试2号', displayName: '陈诚 的 Agent' })
    backend.state.channelMembers.get('general').push('unicode-agent')
    const { user } = await renderWorkspace(backend)
    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, '@陈诚 的')
    await user.click(await screen.findByRole('button', { name: /陈诚 的 Agent.*Pi/ }))
    expect(composer).toHaveValue('@陈诚 的 Agent ')
  })

  it('persists structured mention IDs and opens a thread without leaving #ALL', async () => {
    const { user, backend } = await renderWorkspace()
    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, '@Cod')
    await user.click(await screen.findByRole('button', { name: /Coder.*Codex/ }))
    await user.type(composer, 'hello')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    expect(await screen.findByRole('complementary', { name: 'Thread abc' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '#ALL' })).toBeInTheDocument()
    expect(composer).toHaveValue('')
    expect(backend.state.lastMentionIds).toEqual(['coder'])
    expect(backend.state.channels.some((channel) => channel.id === 'thread-1')).toBe(true)
  })

  it('edits and archives a normal channel while retaining its messages', async () => {
    const backend = createBackend()
    const channel = {
      ...general, id: 'channel-edit', name: 'research', target: '#research', description: '',
      messageCount: 0, seq: 0, system: false, editable: true, ownerId: 'human',
    }
    backend.state.channels.push(channel)
    backend.state.channelMembers.set(channel.id, ['coder', 'planner'])
    backend.state.messages.set(channel.id, [])
    const { user } = await renderWorkspace(backend)
    await user.click(within(screen.getByRole('navigation', { name: 'Channels' })).getByText('research'))
    await user.click(await screen.findByRole('button', { name: 'Channel settings' }))
    const dialog = await screen.findByRole('dialog', { name: 'Channel settings' })
    await user.clear(screen.getByLabelText('Channel name'))
    await user.type(screen.getByLabelText('Channel name'), '研发群')
    await user.type(screen.getByLabelText(/Description/), '第一行{enter}第二行')
    await user.click(screen.getByLabelText('@Coder'))
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))

    expect(await screen.findByRole('heading', { name: '#研发群' })).toBeInTheDocument()
    expect(backend.state.channelMembers.get(channel.id)).toEqual(['planner'])
    expect(channel.description).toBe('第一行\n第二行')
    await user.click(screen.getByRole('button', { name: 'Channel settings' }))
    await user.click(screen.getByRole('button', { name: 'Delete channel' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete channel' })
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }))
    expect(await screen.findByRole('heading', { name: '#ALL' })).toBeInTheDocument()
    expect(backend.state.channels.some((item) => item.id === channel.id)).toBe(false)
    expect(backend.state.messages.has(channel.id)).toBe(true)
  })

  it('updates a manual route selection in place without remounting the conversation', async () => {
    const backend = createBackend()
    const pendingMessage = {
      ...humanMessage('route-message', 'general', 'Choose an expert', 2),
      route: {
        id: 'decision-1', state: 'awaiting_selection', reason: null,
        candidateIds: ['coder', 'planner'], finalAgentIds: [],
      },
      fanout: [],
    }
    const { user } = await renderWorkspace(backend)
    vi.mocked(api).mockImplementation((path, options = {}) => {
      if (path === '/api/channels/general/messages' && options.method === 'POST') {
        return Promise.resolve({ message: pendingMessage, fanout: [] })
      }
      if (path === '/api/messages/route-message/recipients' && options.method === 'POST') {
        const fanout = [{
          deliveryId: 'delivery-route', agentId: 'planner', agentName: 'Planner',
          state: 'pending', routeReason: 'manual_selection',
        }]
        return Promise.resolve({
          ok: true,
          message: {
            ...pendingMessage,
            route: {
              ...pendingMessage.route, state: 'delivered', reason: 'manual_selection', finalAgentIds: ['planner'],
            },
            fanout,
          },
          fanout,
        })
      }
      return backend.handle(path, options)
    })
    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, 'Choose an expert')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    const selection = await screen.findByRole('group', { name: 'Select an agent to answer' })
    expect(within(selection).getByRole('button', { name: 'Coder' })).toBeInTheDocument()

    await user.click(within(selection).getByRole('button', { name: 'Planner' }))

    expect(await screen.findByText(/SELECTED → @Planner/)).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Select an agent to answer' })).not.toBeInTheDocument()
    expect(screen.getByText('Choose an expert')).toBeInTheDocument()
  })

  it('keeps the completed route when an earlier realtime event arrives after sending', async () => {
    const backend = createBackend()
    const noRecipientMessage = {
      ...humanMessage('empty-route-message', 'general', 'Nobody can answer', 2),
      route: {
        id: 'decision-empty', state: 'no_recipient', reason: null,
        candidateIds: [], finalAgentIds: [],
      },
      fanout: [],
    }
    const { user } = await renderWorkspace(backend)
    vi.mocked(api).mockImplementation((path, options = {}) => {
      if (path === '/api/channels/general/messages' && options.method === 'POST') {
        return Promise.resolve({ message: noRecipientMessage, fanout: [] })
      }
      return backend.handle(path, options)
    })
    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, 'Nobody can answer')
    await user.click(screen.getByRole('button', { name: 'Send message' }))
    expect(await screen.findByText('No agent is available to receive this message.')).toBeInTheDocument()

    const source = MockEventSource.instances.find((instance) =>
      instance.url.includes('channel=general') && !instance.closed)
    act(() => source.emit('message.created', {
      message: { ...noRecipientMessage, route: null, fanout: [] },
    }))

    expect(screen.getByText('No agent is available to receive this message.')).toBeInTheDocument()
  })

  it('keeps the latest reply panel when older thread requests finish later', async () => {
    const backend = createBackend()
    backend.state.messages.set('general', [
      humanMessage('message-1', 'general', 'First root', 1),
      humanMessage('message-2', 'general', 'Second root', 2),
    ])
    const pending = new Map()
    vi.mocked(api).mockImplementation((path, options = {}) => {
      const match = path.match(/^\/api\/messages\/([^/]+)\/thread$/)
      if (match && options.method === 'POST') {
        return new Promise((resolve) => {
          pending.set(match[1], () => {
            const latest = match[1] === 'message-2'
            const resultThread = latest
              ? { ...thread, id: 'thread-2', name: 'def', shortId: 'def', rootMessageId: 'message-2' }
              : thread
            if (!backend.state.channels.some((channel) => channel.id === resultThread.id)) {
              backend.state.channels.push(resultThread)
            }
            const rootMessage = backend.state.messages.get('general').find((message) => message.id === match[1])
            resolve({ thread: resultThread, rootMessage })
          })
        })
      }
      return backend.handle(path, options)
    })
    const user = userEvent.setup()
    render(<App />)
    await screen.findByRole('heading', { name: '#ALL' })
    const replies = await screen.findAllByRole('button', { name: 'Reply' })
    await user.click(replies[0])
    await user.click(replies[1])

    await act(async () => { pending.get('message-2')() })
    expect(await screen.findByRole('complementary', { name: 'Thread def' })).toBeInTheDocument()
    await act(async () => { pending.get('message-1')() })
    expect(screen.getByRole('complementary', { name: 'Thread def' })).toBeInTheDocument()
    expect(screen.queryByRole('complementary', { name: 'Thread abc' })).not.toBeInTheDocument()
  })

  it('updates the thread reply badge live from thread.replies.changed events', async () => {
    const backend = createBackend()
    backend.state.messages.set('general', [{
      ...humanMessage('message-1', 'general', 'root question'),
      threadId: 'thread-1', replyCount: 1,
    }])
    await renderWorkspace(backend)
    expect(await screen.findByRole('button', { name: /Thread\s*1\s*reply/ })).toBeInTheDocument()
    const source = MockEventSource.instances.find((instance) =>
      instance.url.includes('channel=general') && !instance.closed)
    act(() => source.emit('thread.replies.changed', {
      parentChannelId: 'general', threadId: 'thread-1', rootMessageId: 'message-1', replyCount: 4,
    }))
    expect(await screen.findByRole('button', { name: /Thread\s*4\s*replies/ })).toBeInTheDocument()
  })

  it('renders Markdown in main messages, thread roots, and replies while sending raw text', async () => {
    const backend = createBackend()
    const rawRoot = '## 主标题\n**主消息粗体** [安全链接](https://example.com) <img src=x onerror=alert(1)>'
    backend.state.messages.set('general', [humanMessage('message-1', 'general', rawRoot)])
    backend.state.messages.set('thread-1', [{
      ...humanMessage('reply-1', 'thread-1', '**回复粗体** 中文 @Coder'),
      senderId: 'coder', senderType: 'agent', senderName: 'Coder',
    }])
    const { user } = await renderWorkspace(backend)
    expect(screen.getByRole('heading', { name: '主标题' })).toBeInTheDocument()
    expect(screen.getByText('主消息粗体')).toHaveProperty('tagName', 'STRONG')
    expect(screen.getByRole('link', { name: '安全链接' })).toHaveAttribute('href', 'https://example.com')
    expect(document.querySelector('.message-content img')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Reply' }))
    const panel = await screen.findByRole('complementary', { name: 'Thread abc' })
    expect(within(panel).getByRole('heading', { name: '主标题' })).toBeInTheDocument()
    expect(within(panel).getByText('主消息粗体')).toHaveProperty('tagName', 'STRONG')
    expect(within(panel).getByText('回复粗体')).toHaveProperty('tagName', 'STRONG')
    const replyContent = within(panel).getByText('回复粗体').closest('.message-content')
    expect(replyContent).toHaveTextContent('中文 @Coder')
    expect(within(replyContent).getByText('@Coder')).toHaveAttribute('data-mention-id', 'coder')
    expect(backend.state.messages.get('general')[0].content).toBe(rawRoot)

    const composer = screen.getByRole('textbox', { name: 'Message ALL' })
    await user.type(composer, '**保持原文** @Coder ')
    await user.click(within(composer.closest('form')).getByRole('button', { name: 'Send message' }))
    const post = vi.mocked(api).mock.calls.find(([path, options]) => path === '/api/channels/general/messages' && options?.method === 'POST')
    expect(JSON.parse(post[1].body).content).toBe('**保持原文** @Coder ')
  })

  it('defaults to Simplified Chinese and persists an English switch from the account menu', async () => {
    const backend = createBackend()
    vi.mocked(api).mockImplementation(backend.handle)
    localStorage.removeItem('agora-language')
    const user = userEvent.setup()
    const first = render(<App />)
    await screen.findByRole('heading', { name: '#ALL' })
    expect(screen.getByRole('button', { name: '聊天' })).toBeInTheDocument()
    // 语言二级菜单收在账号菜单（B 机菜单在设备授权后还有修改密码/账号与数据），顶栏原语言位已让给主题切换。
    await user.click(screen.getByRole('button', { name: '账号菜单' }))
    const menu = screen.getByRole('menu', { name: '账号菜单' })
    const items = within(menu).getAllByRole('menuitem')
    const dataIndex = items.findIndex((item) => item.textContent === '账号与数据')
    const languageIndex = items.findIndex((item) => item.classList.contains('user-menu-language'))
    expect(languageIndex).toBe(dataIndex + 1)
    await user.click(items[languageIndex])
    await user.click(within(menu).getByRole('menuitemradio', { name: 'English' }))
    expect(await screen.findByRole('button', { name: 'Chat' })).toBeInTheDocument()
    expect(localStorage.getItem('agora-language')).toBe('en')

    first.unmount()
    render(<App />)
    await screen.findByRole('heading', { name: '#ALL' })
    await user.click(screen.getByRole('button', { name: 'Account menu' }))
    await user.click(screen.getByRole('menuitem', { name: 'Language' }))
    expect(screen.getByRole('menuitemradio', { name: 'English' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: 'Simplified Chinese' })).toBeInTheDocument()
  })

  it('switches themes from the account menu display-mode submenu and persists the choice', async () => {
    // 现行设计（2b5ee51 起）：主题切换在账号菜单「Display mode」二级菜单里，
    // 三个 menuitemradio；选中即收起菜单并持久化。
    const backend = createBackend()
    vi.mocked(api).mockImplementation(backend.handle)
    localStorage.removeItem('agora-theme')
    delete document.documentElement.dataset.theme
    const user = userEvent.setup()
    render(<App />)
    await screen.findByRole('heading', { name: '#ALL' })

    async function pickTheme(label) {
      await user.click(screen.getByRole('button', { name: 'Account menu' }))
      await user.click(screen.getByRole('menuitem', { name: /Display mode/ }))
      await user.click(screen.getByRole('menuitemradio', { name: label }))
    }

    await pickTheme('Midnight Black')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(localStorage.getItem('agora-theme')).toBe('dark')
    await pickTheme('Tech Blue')
    expect(document.documentElement.dataset.theme).toBe('blue')
    expect(localStorage.getItem('agora-theme')).toBe('blue')
  })
})

describe('channel files', () => {
  it('summarises thread deliverables from the header and jumps to the sharing message', async () => {
    const backend = createBackend()
    backend.state.channels.push(thread)
    backend.state.files.push(threadFile)
    const { user } = await renderWorkspace(backend)

    const filesButton = screen.getByRole('button', { name: 'Files shared in this conversation' })
    expect(filesButton).toHaveTextContent('Files 1')
    await user.click(filesButton)

    const panel = await screen.findByRole('complementary', { name: 'Files' })
    expect(await within(panel).findByText('delivery.md')).toBeInTheDocument()
    expect(within(panel).getByText(/Thread abc/)).toBeInTheDocument()
    expect(within(panel).getByText('1 files')).toBeInTheDocument()
    expect(within(panel).getByRole('link', { name: 'Download delivery.md' })).toBeInTheDocument()

    await user.click(within(panel).getByRole('button', { name: 'Show original message of delivery.md' }))

    const threadPanel = await screen.findByRole('complementary', { name: 'Thread abc' })
    await waitFor(() => expect(threadPanel.querySelector('[data-message-id="reply-1"]')).toHaveClass('located'))
  })

  it('refreshes the open panel and the header badge when files.changed arrives', async () => {
    const backend = createBackend()
    backend.state.channels.push(thread)
    const { user } = await renderWorkspace(backend)
    await user.click(screen.getByRole('button', { name: 'Files shared in this conversation' }))

    const panel = await screen.findByRole('complementary', { name: 'Files' })
    expect(await within(panel).findByText('No files shared yet')).toBeInTheDocument()

    backend.state.files.push(threadFile)
    const source = MockEventSource.instances.find((item) => item.url.includes('channel=general'))
    act(() => source.emit('files.changed', {
      channelId: 'thread-1', parentChannelId: 'general', attachmentIds: [threadFile.id],
    }))

    expect(await within(panel).findByText('delivery.md')).toBeInTheDocument()
    await waitFor(() => expect(
      screen.getByRole('button', { name: 'Files shared in this conversation' }),
    ).toHaveTextContent('Files 1'))
  })

  it('loads an older window to highlight a file shared in the main channel', async () => {
    const backend = createBackend()
    backend.state.truncateHistory = true
    backend.state.messages.set('general', [
      humanMessage('message-1', 'general', 'Older share', 1),
      humanMessage('message-2', 'general', 'Newer note', 2),
    ])
    backend.state.files.push(channelFile)
    const { user } = await renderWorkspace(backend)

    expect(screen.queryByText('Older share')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Files shared in this conversation' }))
    const panel = await screen.findByRole('complementary', { name: 'Files' })
    await user.click(await within(panel).findByRole('button', { name: 'Show original message of notice.md' }))

    const main = document.querySelector('.chat-main')
    await waitFor(() => expect(main.querySelector('[data-message-id="message-1"]')).toHaveClass('located'))
    expect(screen.getByText('Older share')).toBeInTheDocument()
  })

  it('offers the file summary in direct messages too', async () => {
    const backend = createBackend()
    backend.state.files.push({
      ...channelFile, id: 'file-dm', filename: 'dm-note.md', channelId: 'dm-coder', channelKind: 'dm',
      channelName: 'coder', messageId: 'dm-message-1', messageChannelId: 'dm-coder',
    })
    backend.state.messages.set('dm-coder', [humanMessage('dm-message-1', 'dm-coder', 'DM share', 1)])
    const { user } = await renderWorkspace(backend)

    await user.click(within(screen.getByRole('navigation', { name: 'Direct messages' })).getByText('Coder'))
    await screen.findByRole('heading', { name: 'Coder' })
    await user.click(screen.getByRole('button', { name: 'Files shared in this conversation' }))

    const panel = await screen.findByRole('complementary', { name: 'Files' })
    expect(await within(panel).findByText('dm-note.md')).toBeInTheDocument()
    expect(within(panel).getByText(/This conversation/)).toBeInTheDocument()
  })
})

describe('agent presence', () => {
  it('shares the activity snapshot and live transitions across the board, DMs and Agents', async () => {
    const backend = createBackend()
    const { user } = await renderWorkspace(backend)
    const source = MockEventSource.instances.find(({ url }) => url === '/api/activity-board/events')
    const boardRow = { id: coder.id, displayName: coder.displayName, running: true }
    const emitBoard = (agents) => act(() => source.emit('agent.board', {
      generatedAt: new Date().toISOString(), agents,
      counts: { running: agents.length, working: agents.filter((agent) => agent.working).length },
    }))
    const dm = () => within(screen.getByRole('navigation', { name: 'Direct messages' }))
    expect(dm().getByRole('button', { name: /Coder.*Unknown state/ })).toBeInTheDocument()
    emitBoard([{ ...boardRow, working: true }])
    expect(dm().getByRole('button', { name: /Coder.*Working/ })).toBeInTheDocument()
    expect(dm().getByRole('button', { name: /Planner.*Disconnected/ })).toBeInTheDocument()
    expect(screen.getByText('Working · 1')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Agents', exact: true }))
    const tree = within(screen.getByLabelText('Machine and agent resources'))
    await user.click(tree.getByRole('button', { name: /Coder.*Working/ }))
    const detail = within(screen.getByRole('region', { name: 'Resource details' }))
    expect(detail.getAllByText('Working')).toHaveLength(2)
    emitBoard([{ ...boardRow, working: false, idle: true }])
    expect(tree.getByRole('button', { name: /Coder.*Idle/ })).toBeInTheDocument()
    expect(detail.getAllByText('Idle')).toHaveLength(2)
    expect(screen.getByText('Working · 0')).toBeInTheDocument()
    emitBoard([])
    expect(tree.getByRole('button', { name: /Coder.*Disconnected/ })).toBeInTheDocument()
    expect(detail.getAllByText('Disconnected')).toHaveLength(2)
    expect(screen.getByText('No agent session is online')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Chat', exact: true }))
    expect(dm().getByRole('button', { name: /Coder.*Disconnected/ })).toBeInTheDocument()
    emitBoard([{ ...boardRow, working: false, holding: true }])
    expect(dm().getByRole('button', { name: /Coder.*Idle/ })).toBeInTheDocument()
  })

  it('reports connection state only; stale activity frames never read as thinking', () => {
    const activity = { detailKind: 'runtime_error', detail: 'previous failure' }
    expect(agentPresence({ status: 'inactive', started: false, activity }).label).toBe('Offline')
    // 口径修正（2026-12-26）：active+started 视为工作中（Working），不再笼统叫 Online；
    // stopped 空闲态为 Idle（在线待命，非掉线）；offline 布尔供统计复用。
    expect(agentPresence({ status: 'active', started: true, activity }).label).toBe('Working')
    expect(agentPresence({ status: 'active', started: true, activity }).offline).toBe(false)
    expect(agentPresence({ lifecycleState: 'stopped' }).label).toBe('Idle')
    expect(agentPresence({ lifecycleState: 'stopped' }).offline).toBe(false)
    expect(agentPresence({ lifecycleState: 'machine_offline' }).offline).toBe(true)
    expect(agentPresence({ lifecycleState: 'start_failed' }).offline).toBe(true)
  })
})

describe('clipboard', () => {
  // 人类消息已改为直接拖选复制（无复制按钮），复制按钮仅存于 Agent 消息。
  function seedAgentReply(backend) {
    backend.state.messages.set('general', [
      humanMessage('message-1', 'general', 'Hello channel'),
      { ...humanMessage('agent-reply', 'general', 'Agent answer', 2), senderId: 'coder', senderType: 'agent', senderName: 'Coder' },
    ])
    return backend
  }

  it('copies the raw message content from the message action bar', async () => {
    const { user } = await renderWorkspace(seedAgentReply(createBackend()))
    const writeText = vi.fn().mockResolvedValue(undefined)
    navigator.clipboard.writeText = writeText
    const copyButton = screen.getByRole('button', { name: 'Copy' })
    await user.click(copyButton)
    expect(writeText).toHaveBeenCalledWith('Agent answer')
    expect(copyButton).toHaveTextContent('Copied')
    const humanArticle = document.querySelector('[data-message-id="message-1"]')
    expect(within(humanArticle).queryByRole('button', { name: 'Copy' })).not.toBeInTheDocument()
  })

  it('falls back to execCommand when navigator.clipboard is unavailable (plain HTTP)', async () => {
    const { user } = await renderWorkspace(seedAgentReply(createBackend()))
    // 模拟 A 机 http://内网IP:8787 非安全上下文：Clipboard API 不存在。
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    const execCommand = vi.fn(() => true)
    document.execCommand = execCommand
    try {
      const copyButton = screen.getByRole('button', { name: 'Copy' })
      await user.click(copyButton)
      expect(execCommand).toHaveBeenCalledWith('copy')
      expect(copyButton).toHaveTextContent('Copied')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      delete document.execCommand
    }
  })

  it('shows a manual-copy hint when every clipboard path fails', async () => {
    const { user } = await renderWorkspace(seedAgentReply(createBackend()))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    document.execCommand = vi.fn(() => false)
    try {
      await user.click(screen.getByRole('button', { name: 'Copy' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Clipboard access is unavailable')
      expect(screen.getByRole('alert')).toHaveTextContent('Select and copy the text manually.')
    } finally {
      delete document.execCommand
    }
  })
})

describe('resizable panels', () => {
  it('drags the left sidebar wider, clamps to bounds, and persists the width', async () => {
    await renderWorkspace()
    const handle = screen.getByRole('separator', { name: 'Resize left sidebar' })
    const layout = document.querySelector('.chat-layout')
    fireEvent.pointerDown(handle, { clientX: 238, pointerId: 1, button: 0 })
    fireEvent.pointerMove(handle, { clientX: 300, pointerId: 1 })
    expect(layout.style.getPropertyValue('--left-w')).toBe('300px')
    expect(localStorage.getItem('agora-left-width')).toBe('300')
    expect(document.body.classList.contains('resizing-panel')).toBe(true)
    // jsdom 视口 1024px：上限 min(480, 40vw)=409，下限 180。
    fireEvent.pointerMove(handle, { clientX: 5000, pointerId: 1 })
    expect(layout.style.getPropertyValue('--left-w')).toBe('409px')
    fireEvent.pointerMove(handle, { clientX: -500, pointerId: 1 })
    expect(layout.style.getPropertyValue('--left-w')).toBe('180px')
    fireEvent.pointerUp(handle, { pointerId: 1 })
    expect(document.body.classList.contains('resizing-panel')).toBe(false)
  })

  it('restores the stored width on load and resets to default on double-click', async () => {
    localStorage.setItem('agora-left-width', '300')
    await renderWorkspace()
    const layout = document.querySelector('.chat-layout')
    expect(layout.style.getPropertyValue('--left-w')).toBe('300px')
    fireEvent.doubleClick(screen.getByRole('separator', { name: 'Resize left sidebar' }))
    expect(layout.style.getPropertyValue('--left-w')).toBe('238px')
    expect(localStorage.getItem('agora-left-width')).toBe('238')
  })

  it('drags the context panel wider from its left edge and persists it', async () => {
    const { user } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: 'Files shared in this conversation' }))
    const handle = await screen.findByRole('separator', { name: 'Resize context panel' })
    const layout = document.querySelector('.chat-layout')
    fireEvent.pointerDown(handle, { clientX: 600, pointerId: 1, button: 0 })
    fireEvent.pointerMove(handle, { clientX: 500, pointerId: 1 })
    expect(layout.style.getPropertyValue('--ctx-w')).toBe('500px')
    fireEvent.pointerUp(handle, { pointerId: 1 })
    expect(localStorage.getItem('agora-context-width')).toBe('500')
  })
})

describe('agent resources', () => {
  it('accepts Unicode machine names, rejects new dotted names, and applies ready SSE state', async () => {
    const { user } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: 'Machines', exact: true }))
    await user.click(await screen.findByRole('button', { name: 'Add machine' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add machine' })
    await user.type(screen.getByLabelText('Machine name'), 'new.build.machine')
    await user.click(screen.getByRole('button', { name: 'Create machine' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Use letters or numbers in any language')
    await user.clear(screen.getByLabelText('Machine name'))
    await user.type(screen.getByLabelText('Machine name'), '构建机器2号')
    await user.click(screen.getByRole('button', { name: 'Create machine' }))
    expect(await within(dialog).findByText('2. Attach as 构建机器2号')).toBeInTheDocument()
    const writeText = vi.fn().mockResolvedValue(undefined)
    navigator.clipboard.writeText = writeText
    await user.click(within(dialog).getByRole('button', { name: 'Copy command' }))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('/api/computers/machine-2/install.sh | bash'))
    expect(within(dialog).getByRole('link', { name: 'Download script' })).toHaveAttribute('href', 'http://localhost:8787/api/computers/machine-2/install.sh')
    await user.click(within(dialog).getByText('Manual steps (fallback)'))
    await user.click(within(dialog).getByRole('button', { name: 'Copy attach command' }))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('--name 构建机器2号'))

    const source = MockEventSource.instances.find((instance) => instance.url === '/api/events' && !instance.closed)
    act(() => source.emit('machine.status', {
      id: 'machine-2', name: '构建机器2号', online: true, ready: true, status: 'online', runtimes: ['codex'],
    }))
    expect(await within(dialog).findByText('Online')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Done' }))
    expect(await screen.findByRole('heading', { name: '构建机器2号' })).toBeInTheDocument()
  })

  it('edits a pending binding, protects the default machine, and deletes only an empty record', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: 'Machines', exact: true }))
    await user.click(screen.getByRole('button', { name: 'View details' }))
    let dialog = await screen.findByRole('dialog', { name: 'local-computer' })
    expect(within(dialog).getByLabelText('Binding name')).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Delete machine record' })).toBeDisabled()
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await user.click(screen.getByRole('button', { name: 'Add machine' }))
    const addDialog = await screen.findByRole('dialog', { name: 'Add machine' })
    await user.type(within(addDialog).getByLabelText('Machine name'), 'build-machine')
    await user.click(within(addDialog).getByRole('button', { name: 'Create machine' }))
    await within(addDialog).findByText('2. Attach as build-machine')
    await user.click(within(addDialog).getByRole('button', { name: 'Done' }))
    await user.click(await screen.findByRole('button', { name: 'Continue binding' }))
    dialog = await screen.findByRole('dialog', { name: 'build-machine' })
    await user.clear(within(dialog).getByLabelText('Binding name'))
    await user.type(within(dialog).getByLabelText('Binding name'), 'build-renamed')
    await user.clear(within(dialog).getByLabelText('Display name'))
    await user.type(within(dialog).getByLabelText('Display name'), '构建机器')
    await user.click(within(dialog).getByRole('button', { name: 'Refresh install command' }))
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('status')).toHaveTextContent('Machine changes saved.')
    expect(await screen.findByRole('heading', { name: '构建机器' })).toBeInTheDocument()
    expect(backend.state.computers.find((computer) => computer.id === 'machine-2').name).toBe('build-renamed')
    await user.click(screen.getByRole('button', { name: 'Continue binding' }))
    dialog = await screen.findByRole('dialog', { name: '构建机器' })
    expect(within(dialog).getByRole('button', { name: 'Delete machine record' })).toBeEnabled()
    await user.click(within(dialog).getByRole('button', { name: 'Delete machine record' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(backend.state.computers.some((computer) => computer.id === 'machine-2')).toBe(false)
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('Remote workspaces and session files are not deleted'))
  })

  it('detects runtime models, preserves custom provider IDs, and uses display names after creation', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: 'Agents', exact: true }))
    await user.click(await screen.findByRole('button', { name: 'Add agent' }))
    await user.type(screen.getByLabelText('Internal name'), '测试2号')
    await user.type(screen.getByLabelText('Display name'), 'Review Agent')
    await user.type(screen.getByLabelText(/Description/), '负责评审代码{enter}输出风险与测试建议')
    expect(await screen.findByDisplayValue('openai/gpt-test')).toBeInTheDocument()
    expect(screen.getByText('Live model detection completed. Runtime configuration is ready.')).toBeInTheDocument()
    await chooseRuntime(user, 'Pi')
    expect(await screen.findByDisplayValue('deepseek/deepseek-test')).toBeInTheDocument()
    await user.clear(screen.getByLabelText('Model'))
    await user.type(screen.getByLabelText('Model'), 'custom/provider/model')
    await user.click(screen.getByRole('button', { name: 'Create agent' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add agent' })
    expect(await within(dialog).findByText(/startup failed or the machine was unavailable/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Done' }))

    expect(screen.getByRole('heading', { name: 'Review Agent' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '测试2号' })).not.toBeInTheDocument()
    const created = backend.state.agents.find((agent) => agent.id === 'reviewer')
    expect(created.model).toBe('custom/provider/model')
    expect(created.description).toBe('负责评审代码\n输出风险与测试建议')
    await user.click(await screen.findByRole('button', { name: 'Start agent' }))
    expect(await screen.findByRole('status')).toHaveTextContent('@Review Agent is running after the daemon acknowledged its launch.')
    await user.click(screen.getByRole('button', { name: 'Stop agent' }))
    await screen.findByRole('button', { name: 'Start agent' })
    await user.click(screen.getByRole('button', { name: 'Direct message' }))
    expect(await screen.findByRole('heading', { name: 'Review Agent' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Message Review Agent' })).toBeInTheDocument()
  })

  it('retains the complete agent draft after a creation failure', async () => {
    const backend = createBackend()
    backend.state.failAgentCreate = true
    const { user } = await renderWorkspace(backend)
    await user.click(screen.getByRole('button', { name: 'Agents', exact: true }))
    await user.click(await screen.findByRole('button', { name: 'Add agent' }))
    await user.type(screen.getByLabelText('Internal name'), 'reviewer')
    await user.type(screen.getByLabelText('Display name'), 'Review Agent')
    await user.type(screen.getByLabelText(/Description/), '负责评审和验证')
    expect(await screen.findByDisplayValue('openai/gpt-test')).toBeInTheDocument()
    await user.clear(screen.getByLabelText('Model'))
    await user.type(screen.getByLabelText('Model'), 'deepseek/custom-model')
    await user.click(screen.getByRole('button', { name: 'Create agent' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('agent name is already in use')
    expect(screen.getByLabelText('Internal name')).toHaveValue('reviewer')
    expect(screen.getByLabelText('Display name')).toHaveValue('Review Agent')
    expect(screen.getByLabelText(/Description/)).toHaveValue('负责评审和验证')
    expect(screen.getByLabelText('Model')).toHaveValue('deepseek/custom-model')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create agent' })).toBeEnabled())
  })

  it('shows a duplicate display-name error beside the preserved form field', async () => {
    const backend = createBackend()
    backend.state.failAgentCreate = Object.assign(new Error('display name is already in use'), {
      code: 'duplicate_display_name',
    })
    const { user } = await renderWorkspace(backend)
    await user.click(screen.getByRole('button', { name: 'Agents', exact: true }))
    await user.click(await screen.findByRole('button', { name: 'Add agent' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add agent' })
    await user.type(within(dialog).getByLabelText('Internal name'), 'reviewer')
    await user.type(within(dialog).getByLabelText('Display name'), 'Planner')
    await user.type(within(dialog).getByLabelText(/Description/), '负责评审和验证')
    expect(await within(dialog).findByDisplayValue('openai/gpt-test')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Create agent' }))

    expect(within(dialog).getByLabelText('Display name')).toHaveAttribute('aria-invalid', 'true')
    expect(within(dialog).getByLabelText('Display name')).toHaveValue('Planner')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'This display name is already in use or conflicts with an Agent name.',
    )
  })

  it('edits configuration without renaming the internal ID and soft-deletes the agent', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: 'Agents', exact: true }))
    await user.click((await screen.findAllByRole('button', { name: /Coder.*Codex/ }))[0])
    await user.click(await screen.findByRole('button', { name: 'Edit agent' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit agent' })
    expect(within(dialog).queryByLabelText('Internal name')).not.toBeInTheDocument()
    await user.clear(screen.getByLabelText('Display name'))
    await user.type(screen.getByLabelText('Display name'), '首席 Coder')
    await user.clear(screen.getByLabelText(/Description/))
    await user.type(screen.getByLabelText(/Description/), '新职责{enter}输出测试结果')
    await chooseRuntime(user, 'Pi')
    expect(await screen.findByDisplayValue('deepseek/deepseek-test')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Save and restart agent' }))

    expect(await screen.findByRole('status')).toHaveTextContent('@首席 Coder was updated.')
    expect(screen.getByRole('heading', { name: '首席 Coder' })).toBeInTheDocument()
    expect(backend.state.agents.find((agent) => agent.id === 'coder').name).toBe('coder')
    const patchCall = vi.mocked(api).mock.calls.find(([path, options]) => path === '/api/agents/coder' && options?.method === 'PATCH')
    expect(JSON.parse(patchCall[1].body)).not.toHaveProperty('name')
    expect(JSON.parse(patchCall[1].body)).toHaveProperty('restart', true)

    await user.click(screen.getByRole('button', { name: 'Delete agent' }))
    expect(await screen.findByRole('status')).toHaveTextContent('@首席 Coder was deleted.')
    expect(backend.state.agents.some((agent) => agent.id === 'coder')).toBe(false)
    expect(backend.state.channelMembers.get('general')).toEqual(['planner'])
    expect(window.confirm).toHaveBeenCalled()
  })

  it('saves a display-name-only edit without restarting a running agent', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: 'Agents', exact: true }))
    await user.click((await screen.findAllByRole('button', { name: /Coder.*Codex/ }))[0])
    await user.click(screen.getByRole('button', { name: 'Edit agent' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit agent' })
    await user.clear(within(dialog).getByLabelText('Display name'))
    await user.type(within(dialog).getByLabelText('Display name'), 'Coder renamed')
    expect(within(dialog).queryByRole('button', { name: 'Save and restart agent' })).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    const call = vi.mocked(api).mock.calls.find(([path, options]) => path === '/api/agents/coder' && options?.method === 'PATCH')
    expect(JSON.parse(call[1].body)).toHaveProperty('restart', false)
    expect(backend.state.agents.find((agent) => agent.id === 'coder').description).toBe(coder.description)
  })

  it('offers save-only for runtime edits and keeps a failed saved configuration visible', async () => {
    const backend = createBackend()
    const { user } = await renderWorkspace(backend)
    await user.click(screen.getByRole('button', { name: 'Agents', exact: true }))
    await user.click((await screen.findAllByRole('button', { name: /Coder.*Codex/ }))[0])
    await user.click(screen.getByRole('button', { name: 'Edit agent' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit agent' })
    await user.clear(within(dialog).getByLabelText(/Description/))
    await user.type(within(dialog).getByLabelText(/Description/), 'New saved responsibility')
    expect(within(dialog).getByRole('button', { name: 'Save only' })).toBeInTheDocument()
    vi.mocked(api).mockImplementation(async (path, options = {}) => {
      if (path === '/api/agents/coder' && options.method === 'PATCH') {
        const result = await backend.handle(path, options)
        return { ...result, ok: false, configSaved: true, restartResult: { ok: false, error: 'start_rejected' } }
      }
      return backend.handle(path, options)
    })
    await user.click(within(dialog).getByRole('button', { name: 'Save and restart agent' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Configuration was saved, but the Agent restart failed. The new configuration was kept.')
    expect(within(dialog).getByLabelText(/Description/)).toHaveValue('New saved responsibility')
    expect(backend.state.agents.find((agent) => agent.id === 'coder').description).toBe('New saved responsibility')
  })

  it('distinguishes runtime configuration, empty models, offline machines, and detection timeouts', async () => {
    const backend = createBackend()
    backend.state.computers[0].runtimes = ['codex', 'pi', 'builtin', 'kimi-sdk']
    vi.mocked(api).mockImplementation(async (path, options = {}) => {
      const match = path.match(/^\/api\/computers\/([^/]+)\/runtimes\/([^/]+)\/models$/)
      if (match) {
        const runtime = decodeURIComponent(match[2])
        if (runtime === 'codex') return { outcome: { kind: 'missing_config' }, models: [] }
        if (runtime === 'pi') return { outcome: { kind: 'no_models' }, models: [] }
        if (runtime === 'builtin') throw new Error('machine_offline')
        return { outcome: { kind: 'error' }, error: 'model_detection_timeout', models: [] }
      }
      return backend.handle(path, options)
    })
    const user = userEvent.setup()
    render(<App />)
    await screen.findByRole('heading', { name: '#ALL' })
    await user.click(screen.getByRole('button', { name: 'Agents', exact: true }))
    await user.click(await screen.findByRole('button', { name: 'Add agent' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add agent' })
    expect(await within(dialog).findByText(/configuration is incomplete/)).toBeInTheDocument()
    const scope = within(dialog)
    const runtimeSelect = scope.getByRole('combobox', { name: 'Runtime' })
    expect(runtimeSelect).toHaveValue('codex')
    await chooseRuntime(user, 'Pi', scope)
    expect(await scope.findByText(/no models were returned/)).toBeInTheDocument()
    await chooseRuntime(user, 'Built-in Pi', scope)
    expect(await scope.findByText(/machine is offline/)).toBeInTheDocument()
    await chooseRuntime(user, 'Kimi Code', scope)
    expect(await scope.findByText(/Model detection timed out/)).toBeInTheDocument()
    expect(runtimeSelect).toHaveValue('kimi-sdk')
  })
})
