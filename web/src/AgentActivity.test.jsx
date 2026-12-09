import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.jsx'
import { api } from './api.js'

vi.mock('./api.js', () => ({ api: vi.fn() }))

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

const MINUTE = 60_000
const START = Date.now()
const ago = (minutes) => new Date(START - minutes * MINUTE).toISOString()

const thresholds = {
  silenceMs: 15 * MINUTE, backlogMs: 10 * MINUTE, spinCount: 5,
  spinWindowMs: 2 * MINUTE, heartbeatGapMs: 3 * MINUTE, cooldownMs: 5 * MINUTE,
  wakeMs: 10 * MINUTE,
}

const allChannel = {
  id: 'all', name: 'ALL', kind: 'public', type: 'channel', target: '#ALL', description: '',
  messageCount: 0, seq: 0, parentChannelId: null, peer: null, system: true, editable: false, fileCount: 0,
}
const tankChannel = {
  ...allChannel, id: 'tank', name: '坦克大战', target: '#坦克大战', system: false, editable: true,
}
const tetrisChannel = {
  ...allChannel, id: 'tetris', name: '俄罗斯方块开发群', target: '#俄罗斯方块开发群', system: false, editable: true,
}
const computer = {
  id: 'local', serverMachineId: 'server-local', name: 'local-computer', hostname: 'localhost', os: 'darwin',
  runtimes: ['codex'], daemonVersion: '1.0.0', readyAt: ago(60), lastSeenAt: ago(1),
  online: true, ready: true, status: 'online', agentCount: 1, attachCommand: 'agora-computer attach /demo', deletable: false,
}
const qaMember = {
  id: 'qa', name: 'fin_qa', displayName: '测试工程师', kind: 'agent', runtime: 'codex', model: 'gpt-5-codex',
  computerId: 'local', computerName: 'local-computer', status: 'active', started: true,
  description: '负责测试与验收。', pending: 4, sends: 1, lastSeenSeq: 0, sessionId: 'session-qa', activity: null,
}

// The real regression this feature exists for: 41 minutes of a perfectly
// "healthy" runtime, 37 minutes of silence, seven edits of one probe script and
// three unanswered mentions from a different project.
const backlogItems = [
  {
    deliveryId: 'd31', deliverySeq: 31, messageId: 'm31', messageSeq: 31, channelId: 'tank',
    channelKind: 'public', channelLabel: '#坦克大战', parentChannelId: null, senderId: 'human',
    senderName: 'chencheng', createdAt: ago(36), ageMs: 36 * MINUTE, mentioned: true,
    preview: '@测试工程师 坦克大战 PRD 已就绪，请安排验收',
  },
  {
    deliveryId: 'd32', deliverySeq: 32, messageId: 'm32', messageSeq: 12, channelId: 'tetris',
    channelKind: 'public', channelLabel: '#俄罗斯方块开发群', parentChannelId: null, senderId: 'human',
    senderName: 'chencheng', createdAt: ago(35), ageMs: 35 * MINUTE, mentioned: false,
    preview: '俄罗斯方块进展同步',
  },
  {
    deliveryId: 'd33', deliverySeq: 33, messageId: 'm33', messageSeq: 33, channelId: 'tank',
    channelKind: 'public', channelLabel: '#坦克大战', parentChannelId: null, senderId: 'pd',
    senderName: '产品经理', createdAt: ago(21), ageMs: 21 * MINUTE, mentioned: true,
    preview: '@测试工程师 请优先验收坦克大战',
  },
  {
    deliveryId: 'd34', deliverySeq: 34, messageId: 'm34', messageSeq: 34, channelId: 'tank',
    channelKind: 'public', channelLabel: '#坦克大战', parentChannelId: null, senderId: 'pd',
    senderName: '产品经理', createdAt: ago(20), ageMs: 20 * MINUTE, mentioned: true,
    preview: '@测试工程师 提醒：坦克大战等待验收',
  },
]

const baseSignals = [
  {
    kind: 'silent', key: 'silent', severity: 'warning', since: ago(37), ageMs: 37 * MINUTE,
    signature: 'silent:2', metrics: { silenceMs: 37 * MINUTE, thresholdMs: 15 * MINUTE },
    agentId: 'qa', ackedAt: null, notifiedAt: null,
  },
  {
    kind: 'backlog', key: 'backlog', severity: 'critical', since: ago(36), ageMs: 36 * MINUTE,
    signature: 'backlog:m31',
    metrics: { mentioned: 3, total: 4, oldestAgeMs: 36 * MINUTE, thresholdMs: 10 * MINUTE, channels: ['#坦克大战'] },
    agentId: 'qa', ackedAt: null, notifiedAt: null,
  },
  {
    kind: 'spinning', key: 'spinning', severity: 'warning', since: ago(7), ageMs: 7 * MINUTE,
    signature: 'spin:tool:Edit:1',
    metrics: { toolName: 'Edit', target: '/tmp/construct-probe.mjs', repeatCount: 7, spanMs: 6 * MINUTE, thresholdCount: 5 },
    agentId: 'qa', ackedAt: null, notifiedAt: null,
  },
]

const qaBase = {
  id: 'qa', name: 'fin_qa', displayName: '测试工程师', runtime: 'codex', model: 'gpt-5-codex',
  // 服务端看板行透出归属；与 /api/auth/me 的当前用户一致 → 可治理。
  creatorId: 'human',
  computerId: 'local', computerName: 'local-computer', status: 'active', lifecycleState: 'running',
  lifecycleError: null, operationType: null, running: true,
  session: { startedAt: ago(41), elapsedMs: 41 * MINUTE, sessionId: 'session-qa' },
  currentAction: {
    toolName: 'Edit', target: '/tmp/construct-probe.mjs', label: 'Edit', detailKind: 'tool_started',
    since: ago(7), lastAt: ago(1), repeatCount: 7, frameCount: 7, spanMs: 6 * MINUTE, isHeartbeat: false,
  },
  output: {
    lastMessageAt: ago(37), lastMessageId: 'm0', lastMessageChannelId: 'tetris',
    silenceMs: 37 * MINUTE, silenceSince: ago(37), sessionMessageCount: 1,
  },
  backlog: {
    total: 4, mentioned: 3, oldestAgeMs: 36 * MINUTE, oldestAt: ago(36),
    oldestMentionedAgeMs: 36 * MINUTE, oldestMentionedAt: ago(36), oldestMentionedMessageId: 'm31',
    byChannel: [
      { channelId: 'tank', channelLabel: '#坦克大战', channelKind: 'public', parentChannelId: null, total: 3, mentioned: 3, oldestAgeMs: 36 * MINUTE },
      { channelId: 'tetris', channelLabel: '#俄罗斯方块开发群', channelKind: 'public', parentChannelId: null, total: 1, mentioned: 0, oldestAgeMs: 35 * MINUTE },
    ],
    items: backlogItems,
  },
  activity: {
    lastAt: ago(0.2), gapMs: 12_000, detailKind: 'tool_end', detail: 'Tool finished',
    isHeartbeat: true, frames: 47,
  },
  pending: 4, sends: 1, lastSeenSeq: 0,
  idle: false, owesReceipt: true, working: true, holding: false,
  // Only real actions survive the collapse. Forty heartbeats used to be a row of
  // their own, which is how one direct question became sixty timeline entries.
  timeline: [
    { at: ago(7), lastAt: ago(1), count: 7, detailKind: 'tool_started', detail: 'Edit', toolName: 'Edit', target: '/tmp/construct-probe.mjs', text: null, isHeartbeat: false },
  ],
  timelineStats: {
    frames: 47, actionFrames: 7, heartbeatFrames: 40, envelopeFrames: 0,
    collapsedRows: 1, lastActionAt: ago(1),
  },
}

const quietAgent = {
  ...qaBase,
  idle: true,
  owesReceipt: false,
  working: false,
  holding: false,
  currentAction: null,
  backlog: {
    total: 0, mentioned: 0, oldestAgeMs: 0, oldestAt: null, oldestMessageId: null,
    oldestMentionedAgeMs: 0, oldestMentionedAt: null, oldestMentionedMessageId: null,
    byChannel: [], items: [],
  },
  activity: { lastAt: null, gapMs: null, detailKind: null, detail: null, isHeartbeat: false, frames: 0 },
  timeline: [],
  timelineStats: {
    frames: 0, actionFrames: 0, heartbeatFrames: 0, envelopeFrames: 0,
    collapsedRows: 0, lastActionAt: null,
  },
}

// A parked decision is a neutral wait: the agent explicitly asked a human to
// decide, and a later message queued behind that open question. Neither is an
// anomaly, and neither owes a receipt.
const heldItems = [
  {
    decisionId: 'rd-held-1', messageId: 'm41', channelId: 'tank', channelLabel: '#坦克大战',
    heldReason: 'waiting_human', createdAt: ago(12), senderId: 'qa', senderName: '测试工程师',
    preview: '@chencheng 坦克大战验收口径需要拍板：按 A 还是 B？',
  },
  {
    decisionId: 'rd-held-2', messageId: 'm42', channelId: 'tank', channelLabel: '#坦克大战',
    heldReason: 'gate_active', createdAt: ago(10), senderId: 'pd', senderName: '产品经理',
    preview: '@测试工程师 补充：验收范围含回归',
  },
]

const waitingAgent = {
  ...quietAgent,
  idle: false,
  waitingHuman: { count: 2, items: heldItems },
}

const ccItem = {
  deliveryId: 'd41', deliverySeq: 41, messageId: 'm41', messageSeq: 41, channelId: 'tank',
  channelKind: 'public', channelLabel: '#坦克大战', parentChannelId: null, senderId: 'rd',
  senderName: '开发工程师', createdAt: ago(30), ageMs: 30 * MINUTE, mentioned: true,
  humanDirected: true, awaitHuman: false,
  preview: '@chencheng 阶段汇报：坦克大战联调完成（@测试工程师 知会）',
}

const ccAgent = {
  ...quietAgent,
  idle: false,
  owesReceipt: false,
  backlog: {
    total: 1, mentioned: 0, owed: 0, humanDirected: 1,
    oldestAgeMs: 30 * MINUTE, oldestAt: ago(30), oldestMessageId: 'm41',
    oldestMentionedAgeMs: 0, oldestMentionedAt: null, oldestMentionedMessageId: null,
    byChannel: [
      { channelId: 'tank', channelLabel: '#坦克大战', channelKind: 'public', parentChannelId: null, total: 1, mentioned: 0, oldestAgeMs: 30 * MINUTE },
    ],
    items: [ccItem],
  },
}

const DRAFT = [
  '@测试工程师 进度催办（以下均为服务端客观信号，不是主观评价）：',
  '- 你已 37 分钟 没有在频道发言，同时还有 4 条投递未消费。',
  '- 有 3 条 @你 的消息尚未处理，最老已等待 36 分钟，来自 #坦克大战(3)。',
  '- 当前动作：Edit /tmp/construct-probe.mjs，已连续重复 7 次。',
].join('\n')

function createBackend() {
  const state = {
    running: true,
    agent: qaBase,
    signals: baseSignals,
    acked: new Set(),
    mutedUntil: null,
    nudges: [],
    restarts: 0,
    restartFails: false,
    gateReleases: [],
    channels: [allChannel, tankChannel, tetrisChannel],
  }

  function payload() {
    const muted = Boolean(state.mutedUntil)
    const signals = state.signals.map((signal) => {
      const acked = state.acked.has(signal.kind)
      return { ...signal, acked, muted, cooling: false, suppressed: acked || muted }
    })
    const attention = signals.filter((signal) => !signal.suppressed)
    const agent = { ...state.agent, signals, attention, mutedUntil: state.mutedUntil }
    const agents = state.running ? [agent] : []
    const held = agents.flatMap((item) => item.waitingHuman?.items || [])
    return {
      generatedAt: new Date().toISOString(),
      thresholds,
      agents,
      attention: attention.map((signal) => ({
        agentId: 'qa', agentName: 'fin_qa', displayName: '测试工程师', key: signal.key,
        kind: signal.kind, severity: signal.severity, since: signal.since,
        ageMs: signal.ageMs, signature: signal.signature, metrics: signal.metrics,
      })),
      waitingHuman: {
        gates: [...new Set(held.map((item) => item.channelId))].map((channelId) => ({ channelId })),
        heldCount: held.length,
        held,
      },
      counts: {
        running: agents.length,
        working: agents.filter((item) => item.working).length,
        attention: attention.length,
        agentsWithAttention: attention.length ? 1 : 0,
        critical: attention.filter((signal) => signal.severity === 'critical').length,
        waitingHuman: held.length,
      },
    }
  }

  async function handle(path, options = {}) {
    const method = options.method || 'GET'
    const pathname = path.split('?')[0]
    const body = options.body ? JSON.parse(options.body) : {}
    if (pathname === '/api/channels' && method === 'GET') return { channels: state.channels }
    if (pathname === '/api/agents' && method === 'GET') return { agents: [qaMember] }
    if (pathname === '/api/computers' && method === 'GET') return { computers: [computer] }
    if (pathname === '/api/auth/me') return { user: { id: 'human', name: 'chencheng', displayName: 'chencheng' } }
    if (pathname === '/api/activity-board' && method === 'GET') return payload()

    const boardAgent = pathname.match(/^\/api\/activity-board\/agents\/([^/]+)$/)
    if (boardAgent && method === 'GET') {
      return { generatedAt: new Date().toISOString(), thresholds, agent: payload().agents[0] || { ...state.agent, signals: [], attention: [] } }
    }
    if (pathname === '/api/activity-board/ack' && method === 'POST') {
      state.acked.add(body.signalKey)
      return payload()
    }
    if (pathname === '/api/activity-board/mute' && method === 'POST') {
      state.mutedUntil = body.minutes === 0 ? null : new Date(Date.now() + body.minutes * MINUTE).toISOString()
      return payload()
    }

    const draft = pathname.match(/^\/api\/agents\/([^/]+)\/nudge-draft$/)
    if (draft && method === 'GET') return { ok: true, agentId: draft[1], draft: DRAFT }

    const nudge = pathname.match(/^\/api\/agents\/([^/]+)\/nudge$/)
    if (nudge && method === 'POST') {
      state.nudges.push(body)
      return { ok: true, duplicate: false, draft: DRAFT, message: { id: 'nudge-1' }, channel: tankChannel, fanout: [] }
    }

    const restart = pathname.match(/^\/api\/agents\/([^/]+)\/restart$/)
    if (restart && method === 'POST') {
      state.restarts += 1
      if (state.restartFails) {
        throw Object.assign(new Error('start_rejected'), { code: 'restart_failed', status: 502 })
      }
      return { ok: true, sent: true, started: true, state: 'running', error: null }
    }

    const dm = pathname.match(/^\/api\/agents\/([^/]+)\/dm$/)
    if (dm && method === 'POST') {
      const channel = { ...allChannel, id: 'dm-qa', name: 'fin_qa', kind: 'dm', type: 'dm', target: 'dm:@fin_qa', peer: { id: 'qa', name: 'fin_qa', displayName: '测试工程师' } }
      if (!state.channels.some((item) => item.id === channel.id)) state.channels.push(channel)
      return { channel }
    }

    const members = pathname.match(/^\/api\/channels\/([^/]+)\/members$/)
    if (members && method === 'GET') return { agents: [qaMember] }

    const messages = pathname.match(/^\/api\/channels\/([^/]+)\/messages$/)
    if (messages && method === 'GET') {
      const channel = state.channels.find((item) => item.id === decodeURIComponent(messages[1]))
      return { messages: [], channel, rootMessage: null, has_older: false, has_more: false }
    }

    const gateRelease = pathname.match(/^\/api\/channels\/([^/]+)\/gate\/release$/)
    if (gateRelease && method === 'POST') {
      const channelId = decodeURIComponent(gateRelease[1])
      state.gateReleases.push(channelId)
      const waiting = state.agent.waitingHuman || { count: 0, items: [] }
      const remaining = waiting.items.filter((item) => item.channelId !== channelId)
      const released = waiting.items.length - remaining.length
      state.agent = { ...state.agent, waitingHuman: { count: remaining.length, items: remaining } }
      return { ok: true, gateReleased: released, decisions: [] }
    }
    throw new Error(`Unexpected ${method} ${path}`)
  }

  return { state, handle, payload }
}

async function renderWorkspace(backend = createBackend(), { expectChip = true } = {}) {
  vi.mocked(api).mockImplementation(backend.handle)
  const user = userEvent.setup()
  render(<App />)
  // 手机端首页是会话列表（无 #ALL 标题），PC 端仍是聊天页标题。
  await waitFor(() => {
    const ready = screen.queryByRole('heading', { name: '#ALL' }) || document.querySelector('.conversation-list')
    expect(ready).toBeTruthy()
  })
  if (expectChip) await screen.findByRole('button', { name: '查看 测试工程师 的运行详情' })
  return { user, backend }
}

function boardSource() {
  return MockEventSource.instances.find((instance) => instance.url === '/api/activity-board/events' && !instance.closed)
}

beforeEach(() => {
  MockEventSource.instances = []
  localStorage.setItem('agora-language', 'zh-CN')
  vi.stubGlobal('EventSource', MockEventSource)
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('global agent activity strip', () => {
  it('shows only running agents with objective facts and never a progress bar', async () => {
    await renderWorkspace()
    const strip = document.querySelector('.activity-strip')
    expect(strip).toHaveTextContent('在线 · 1')
    expect(strip).toHaveTextContent('工作中 · 1')
    const chip = screen.getByRole('button', { name: '查看 测试工程师 的运行详情' })
    expect(chip).toHaveTextContent('测试工程师')
    expect(chip).toHaveTextContent('Edit · construct-probe.mjs')
    expect(chip).toHaveTextContent('×7')
    expect(chip).toHaveTextContent('37m')
    expect(chip).toHaveTextContent('@3')
    expect(screen.getByRole('button', { name: '3 项需介入' })).toBeInTheDocument()
    expect(document.querySelector('[role="progressbar"]')).not.toBeInTheDocument()
    expect(strip.textContent).not.toMatch(/%|ETA|预计/)
  })

  it('collapses to a quiet band and remembers the choice', async () => {
    const { user } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '收起 Agent 运行状态' }))
    expect(screen.queryByRole('button', { name: '查看 测试工程师 的运行详情' })).not.toBeInTheDocument()
    expect(localStorage.getItem('agora-activity-strip-collapsed')).toBe('1')
    expect(document.querySelector('.activity-strip')).toHaveAttribute('data-collapsed', 'true')
    await user.click(screen.getByRole('button', { name: '展开 Agent 运行状态' }))
    expect(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' })).toBeInTheDocument()
    expect(localStorage.getItem('agora-activity-strip-collapsed')).toBe('0')
  })

  it('defaults to collapsed on phone-width viewports unless the user chose otherwise', async () => {
    vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(max-width: 700px)', media: query, addEventListener() {}, removeEventListener() {} }))
    await renderWorkspace(createBackend(), { expectChip: false })
    expect(document.querySelector('.activity-strip')).toHaveAttribute('data-collapsed', 'true')
    expect(screen.queryByRole('button', { name: '查看 测试工程师 的运行详情' })).not.toBeInTheDocument()
    cleanup()
    localStorage.setItem('agora-activity-strip-collapsed', '0')
    await renderWorkspace()
    expect(document.querySelector('.activity-strip')).toHaveAttribute('data-collapsed', 'false')
  })

  it('reduces to a single low-contrast line when the daemon reports nothing running', async () => {
    const backend = createBackend()
    await renderWorkspace(backend)
    backend.state.running = false
    act(() => boardSource().emit('agent.board', backend.payload()))
    expect(await screen.findByText('当前没有在线的 Agent 会话')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看 测试工程师 的运行详情' })).not.toBeInTheDocument()
  })

  it('reads a finished turn as awaiting receipt, never as a current action', async () => {
    const backend = createBackend()
    backend.state.agent = {
      ...qaBase,
      working: false,
      holding: false,
      idle: false,
      currentAction: null,
      activity: { ...qaBase.activity, lastAt: ago(38), gapMs: 38 * MINUTE, isHeartbeat: false },
      timelineStats: { ...qaBase.timelineStats, lastActionAt: ago(38) },
    }
    backend.state.signals = []
    await renderWorkspace(backend)
    const strip = document.querySelector('.activity-strip')
    expect(strip).toHaveTextContent('在线 · 1')
    expect(strip).toHaveTextContent('工作中 · 0')
    // The visible chip is accounted for in the lead counts.
    expect(strip).toHaveTextContent('待回执 · 1')
    const chip = screen.getByRole('button', { name: '查看 测试工程师 的运行详情' })
    expect(chip).toHaveTextContent('4 条投递待回执')
    expect(chip).not.toHaveTextContent('Edit')
    expect(chip).not.toHaveTextContent('×7')
  })

  it('shows a control-plane hold as neither working nor idle', async () => {
    const backend = createBackend()
    backend.state.agent = {
      ...quietAgent,
      idle: false,
      holding: true,
      activity: {
        lastAt: ago(0.1), gapMs: 6_000, detailKind: 'freshness_hold',
        detail: 'decision: local hold', isHeartbeat: false, frames: 12,
      },
      timelineStats: {
        frames: 12, actionFrames: 0, heartbeatFrames: 0, envelopeFrames: 12,
        collapsedRows: 0, lastActionAt: null,
      },
    }
    backend.state.signals = []
    await renderWorkspace(backend)
    const strip = document.querySelector('.activity-strip')
    expect(strip).toHaveTextContent('工作中 · 0')
    // A parked session is visible, so the lead must count it too.
    expect(strip).toHaveTextContent('暂缓 · 1')
    const chip = screen.getByRole('button', { name: '查看 测试工程师 的运行详情' })
    expect(chip).toHaveTextContent('本地暂缓 · 等待重试')
    expect(chip).not.toHaveTextContent('空闲')
  })

  it('shows a waiting-human session as a calm neutral chip, never an anomaly', async () => {
    const backend = createBackend()
    backend.state.agent = waitingAgent
    backend.state.signals = []
    const { user } = await renderWorkspace(backend)
    expect(document.querySelector('.activity-strip')).toHaveTextContent('工作中 · 0')
    const chip = screen.getByRole('button', { name: '查看 测试工程师 的运行详情' })
    expect(chip).toHaveTextContent('等人类确认')
    const badge = [...chip.querySelectorAll('.activity-chip-badge')].find((node) => node.textContent.includes('等人类'))
    expect(badge).toHaveTextContent('等人类 ×2')
    expect(badge).toHaveAttribute('data-level', 'calm')
    expect(screen.queryByRole('button', { name: /项需介入/ })).not.toBeInTheDocument()

    const tail = screen.getByRole('button', { name: '2 项等人类确认' })
    expect(tail).toHaveAttribute('data-critical', 'false')
    await user.click(tail)
    expect(await screen.findByRole('dialog', { name: 'Agent 运行详情' })).toBeInTheDocument()
  })
})

describe('agent run drawer', () => {
  it('reports silence, backlog, repetition and session length instead of a percentage', async () => {
    const { user } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    expect(await within(drawer).findByText('37 分钟')).toBeInTheDocument()
    expect(within(drawer).getByText('41 分钟')).toBeInTheDocument()
    const repeatTile = within(drawer).getByText('当前动作重复').closest('.activity-tile')
    expect(within(repeatTile).getByText('×7')).toBeInTheDocument()
    expect(within(repeatTile).getByText('Edit · construct-probe.mjs')).toBeInTheDocument()
    expect(within(drawer).getByText('对外沉默')).toBeInTheDocument()
    expect(within(drawer).getByText('待处理 @我')).toBeInTheDocument()
    expect(within(drawer).getByText('运行中')).toBeInTheDocument()
    expect(within(drawer).getByText('长时间未在频道回执')).toBeInTheDocument()
    expect(within(drawer).getByText('@我 的消息未处理')).toBeInTheDocument()
    expect(within(drawer).getByText('反复执行同一动作')).toBeInTheDocument()
    expect(within(drawer).getByText(/Edit 针对 construct-probe\.mjs 在 6 分钟 内执行了 7 次/)).toBeInTheDocument()
    expect(within(drawer).getAllByText('#坦克大战').length).toBe(3)
    // The envelope is summarised, never listed: one collapsed action row, and a
    // plain-language account of what was folded away.
    expect(drawer.querySelectorAll('.activity-timeline-row')).toHaveLength(1)
    expect(within(drawer).getByText('7 个真实动作 · 最新在前')).toBeInTheDocument()
    expect(within(drawer).getByText(/共 47 帧，其中 7 个是真实动作；已折叠 0 帧传输信封与 40 帧心跳/)).toBeInTheDocument()
    expect(within(drawer).queryByText('心跳')).not.toBeInTheDocument()
    expect(within(drawer).getByText(/最后一个真实动作发生在/)).toBeInTheDocument()
    expect(drawer.querySelector('[role="progressbar"]')).not.toBeInTheDocument()
    expect(drawer.textContent).not.toMatch(/%|ETA/)
  })

  it('acknowledges one signal without hiding the others', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '3 项需介入' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    const silent = within(drawer).getByText('长时间未在频道回执').closest('.activity-signal')
    await user.click(within(silent).getByRole('button', { name: '知道了' }))

    const call = vi.mocked(api).mock.calls.find(([path, options]) => path === '/api/activity-board/ack' && options?.method === 'POST')
    expect(JSON.parse(call[1].body)).toEqual({ agentId: 'qa', signalKey: 'silent' })
    await waitFor(() => expect(silent).toHaveAttribute('data-suppressed', 'true'))
    expect(within(silent).getByText('已确认')).toBeInTheDocument()
    expect(backend.state.acked.has('silent')).toBe(true)
    expect(await screen.findByRole('button', { name: '2 项需介入' })).toBeInTheDocument()
  })

  it('shows a shared agent read-only: evidence visible, governance actions hidden', async () => {
    const backend = createBackend()
    backend.state.agent = { ...qaBase, creatorId: 'someone-else' }
    const { user } = await renderWorkspace(backend)
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    expect(within(drawer).getByText('来自其他成员共享 · 仅查看')).toBeInTheDocument()
    // 活动证据照常可见，治理动作与服务端 ownAgent 门控同口径隐藏。
    expect(within(drawer).getByText('长时间未在频道回执')).toBeInTheDocument()
    expect(within(drawer).getAllByText('只有创建者可以确认此信号。').length).toBe(3)
    expect(within(drawer).queryByRole('button', { name: '知道了' })).not.toBeInTheDocument()
    expect(within(drawer).queryByRole('button', { name: '静音此 Agent 30 分钟' })).not.toBeInTheDocument()
    expect(drawer.querySelector('.activity-foot-actions')).not.toBeInTheDocument()
  })

  it('mutes an agent for thirty minutes and lifts the mute again', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    await user.click(await within(drawer).findByRole('button', { name: '静音此 Agent 30 分钟' }))

    const mute = vi.mocked(api).mock.calls.find(([path, options]) => path === '/api/activity-board/mute' && options?.method === 'POST')
    expect(JSON.parse(mute[1].body)).toEqual({ agentId: 'qa', minutes: 30 })
    expect(await within(drawer).findByRole('button', { name: /已静音至 .* · 解除/ })).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('button', { name: /项需介入/ })).not.toBeInTheDocument())

    await user.click(within(drawer).getByRole('button', { name: /已静音至 .* · 解除/ }))
    await waitFor(() => expect(backend.state.mutedUntil).toBe(null))
    expect(await screen.findByRole('button', { name: '3 项需介入' })).toBeInTheDocument()
  })

  it('previews the server draft and sends the nudge to an explicitly chosen channel', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    await user.click(within(drawer).getByRole('button', { name: '催办进度回执' }))

    const textarea = await within(drawer).findByLabelText('催办消息')
    await waitFor(() => expect(textarea).toHaveValue(DRAFT))
    expect(within(drawer).getByLabelText('发送到')).toHaveValue('')
    await user.selectOptions(within(drawer).getByLabelText('发送到'), 'tank')
    await user.click(within(drawer).getByRole('button', { name: '发送催办' }))

    expect(await within(drawer).findByText('催办已发送到#坦克大战。')).toBeInTheDocument()
    expect(backend.state.nudges).toHaveLength(1)
    expect(backend.state.nudges[0].channelId).toBe('tank')
    expect(backend.state.nudges[0].content).toBe(DRAFT)
  })

  it('defaults the nudge to the private conversation with no implicit channel', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    await user.click(within(drawer).getByRole('button', { name: '催办进度回执' }))
    const textarea = await within(drawer).findByLabelText('催办消息')
    await waitFor(() => expect(textarea).toHaveValue(DRAFT))
    await user.click(within(drawer).getByRole('button', { name: '发送催办' }))

    expect(await within(drawer).findByText('催办已发送到私信会话。')).toBeInTheDocument()
    expect(backend.state.nudges[0]).not.toHaveProperty('channelId')
  })

  it('requires confirmation before restarting and reports a failed launch honestly', async () => {
    const backend = createBackend()
    backend.state.restartFails = true
    const { user } = await renderWorkspace(backend)
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    await user.click(within(drawer).getByRole('button', { name: '重启 Agent' }))
    expect(backend.state.restarts).toBe(0)
    expect(within(drawer).getByText(/重启会终止当前会话/)).toBeInTheDocument()
    await user.click(within(drawer).getByRole('button', { name: '确认重启' }))

    expect(await within(drawer).findByRole('alert')).toHaveTextContent('start_rejected')
    expect(backend.state.restarts).toBe(1)
    expect(within(drawer).queryByText(/已在 daemon 回执确认后重新运行/)).not.toBeInTheDocument()
  })

  it('confirms a successful restart only after the daemon receipt', async () => {
    const { user, backend } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    await user.click(within(drawer).getByRole('button', { name: '重启 Agent' }))
    await user.click(within(drawer).getByRole('button', { name: '确认重启' }))
    expect(await within(drawer).findByText(/已在 daemon 回执确认后重新运行/)).toBeInTheDocument()
    expect(backend.state.restarts).toBe(1)
  })

  it('jumps from a queued mention to the channel that owns the work', async () => {
    const { user } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    const item = within(drawer).getByText('@测试工程师 坦克大战 PRD 已就绪，请安排验收').closest('.activity-backlog')
    await user.click(within(item).getByRole('button', { name: '打开频道' }))
    expect(await screen.findByRole('heading', { name: '#坦克大战' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Agent 运行详情' })).not.toBeInTheDocument()
  })

  it('closes on Escape and keeps the strip mounted', async () => {
    const { user } = await renderWorkspace()
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Agent 运行详情' })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' })).toBeInTheDocument()
  })

  it('renders the same evidence in English', async () => {
    localStorage.setItem('agora-language', 'en')
    const backend = createBackend()
    vi.mocked(api).mockImplementation(backend.handle)
    const user = userEvent.setup()
    render(<App />)
    await screen.findByRole('button', { name: 'Open run details of 测试工程师' })
    expect(screen.getByRole('button', { name: '3 need attention' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Open run details of 测试工程师' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent run details' })
    expect(await within(drawer).findByText('37 minutes')).toBeInTheDocument()
    expect(within(drawer).getByText('Silent in channel')).toBeInTheDocument()
    expect(within(drawer).getByText('No reply in the channel')).toBeInTheDocument()
    expect(within(drawer).getByText(/real actions out of/)).toBeInTheDocument()
  })

  it('hides a healthy idle agent from the strip instead of listing noise', async () => {
    const backend = createBackend()
    backend.state.agent = quietAgent
    backend.state.signals = []
    await renderWorkspace(backend, { expectChip: false })
    const strip = document.querySelector('.activity-strip')
    expect(strip).toHaveTextContent('在线 · 1')
    expect(strip).toHaveTextContent('工作中 · 0')
    expect(await screen.findByText('全部会话空闲 · 无异常')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看 测试工程师 的运行详情' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /项需介入/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /项等人类确认/ })).not.toBeInTheDocument()
  })

  it('lists held deliveries with their reason and resumes the relay on demand', async () => {
    const backend = createBackend()
    backend.state.agent = waitingAgent
    backend.state.signals = []
    const { user } = await renderWorkspace(backend)
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    const section = within(drawer).getByRole('region', { name: '等人类确认' })
    expect(within(section).getByText('挂起等待人类在频道回复；消息不会丢失，回复后按先后顺序自动释放。')).toBeInTheDocument()
    expect(within(section).getByText('@chencheng 坦克大战验收口径需要拍板：按 A 还是 B？')).toBeInTheDocument()
    expect(within(section).getByText('前方请示未决 · 已暂停')).toBeInTheDocument()
    const flags = section.querySelectorAll('.activity-backlog-flag[data-kind="human"]')
    expect(flags).toHaveLength(2)

    // The human's silence is not the agent's fault: the silence tile stays calm.
    const silenceTile = within(drawer).getByText('对外沉默').closest('.activity-tile')
    expect(silenceTile).toHaveAttribute('data-level', 'calm')
    expect(within(silenceTile).getByText('无待处理投递 · 空闲')).toBeInTheDocument()
    expect(within(drawer).getByText('未观察到异常信号。忙碌本身不是故障。')).toBeInTheDocument()

    await user.click(within(section).getAllByRole('button', { name: '恢复接力' })[0])
    expect(await within(drawer).findByText('已释放 2 条挂起投递。')).toBeInTheDocument()
    expect(backend.state.gateReleases).toEqual(['tank'])
    await waitFor(() => expect(within(drawer).queryByRole('region', { name: '等人类确认' })).not.toBeInTheDocument())
    await waitFor(() => expect(screen.queryByRole('button', { name: /项等人类确认/ })).not.toBeInTheDocument())
  })

  it('marks human-directed cc as evidence, never as an owed receipt', async () => {
    const backend = createBackend()
    backend.state.agent = ccAgent
    backend.state.signals = []
    const { user } = await renderWorkspace(backend)
    const chip = screen.getByRole('button', { name: '查看 测试工程师 的运行详情' })
    const queuedBadge = [...chip.querySelectorAll('.activity-chip-badge')].find((node) => node.textContent === '1')
    expect(queuedBadge).toHaveAttribute('data-level', 'calm')
    expect(queuedBadge).toHaveAttribute('title', '主送人类的知会；人类未回复不算 Agent 欠回执。')
    expect(chip).not.toHaveTextContent('投递待回执')

    await user.click(chip)
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    const inbox = within(drawer).getByRole('region', { name: '未消费的收件' })
    expect(within(inbox).getByText(/1 条知会人类 · 不计欠回执/)).toBeInTheDocument()
    const item = within(inbox).getByText(ccItem.preview).closest('.activity-backlog')
    expect(item).toHaveAttribute('data-mentioned', 'false')
    const flag = within(item).getByText('知会人类')
    expect(flag).toHaveAttribute('data-kind', 'human')
    expect(flag).toHaveAttribute('title', '主送人类的知会；人类未回复不算 Agent 欠回执。')
    expect(item.querySelector('.activity-backlog-flag:not([data-kind])')).toBeNull()
    const silenceTile = within(drawer).getByText('对外沉默').closest('.activity-tile')
    expect(silenceTile).toHaveAttribute('data-level', 'calm')
  })

  it('renders the waiting-human state in English', async () => {
    localStorage.setItem('agora-language', 'en')
    const backend = createBackend()
    backend.state.agent = waitingAgent
    backend.state.signals = []
    vi.mocked(api).mockImplementation(backend.handle)
    const user = userEvent.setup()
    render(<App />)
    const chip = await screen.findByRole('button', { name: 'Open run details of 测试工程师' })
    expect(chip).toHaveTextContent('Waiting for a human decision')
    expect(chip).toHaveTextContent('awaiting human ×2')
    expect(screen.getByRole('button', { name: '2 waiting on a human' })).toBeInTheDocument()
    await user.click(chip)
    const drawer = await screen.findByRole('dialog', { name: 'Agent run details' })
    const section = within(drawer).getByRole('region', { name: 'Waiting on a human' })
    expect(within(section).getByText('Paused behind an open question')).toBeInTheDocument()
    expect(within(section).getAllByRole('button', { name: 'Resume delivery' })).toHaveLength(2)
  })

  it('names the delivery wake-up chain when delivered work was never picked up', async () => {
    const backend = createBackend()
    backend.state.agent = quietAgent
    backend.state.signals = [{
      kind: 'unwoken', key: 'unwoken', severity: 'critical', since: ago(40), ageMs: 40 * MINUTE,
      signature: 'unwoken:m31', agentId: 'qa', ackedAt: null, notifiedAt: null,
      metrics: {
        pending: 4, mentioned: 3, waitedMs: 40 * MINUTE, thresholdMs: 10 * MINUTE,
        oldestAt: ago(40), lastActivityAt: null, lastMessageAt: ago(37), channels: ['#坦克大战'],
      },
    }]
    const { user } = await renderWorkspace(backend)
    expect(screen.getByRole('button', { name: '1 项需介入' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '查看 测试工程师 的运行详情' }))
    const drawer = await screen.findByRole('dialog', { name: 'Agent 运行详情' })
    const signal = within(drawer).getByText('投递未唤醒会话').closest('.activity-signal')
    expect(signal).toHaveAttribute('data-severity', 'critical')
    expect(within(signal).getByText(/4 条投递已等待 40 分钟，这期间没有任何动作也没有任何回执/)).toBeInTheDocument()
    expect(within(signal).getByText(/这指向投递唤醒链路，而不是执行慢/)).toBeInTheDocument()
  })
})