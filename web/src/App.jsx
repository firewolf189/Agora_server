import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import './App.css'
import { api } from './api.js'
import { UNAUTHORIZED_EVENT } from './authToken.js'
// 管理与引导视图非首屏必需：懒加载独立 chunk，进对应页才拉取。
const AdminSettingsView = lazy(() => import('./components/AdminSettingsView.jsx'))
import AgentsView from './components/AgentsView.jsx'
import AgentActivityDrawer from './components/AgentActivityDrawer.jsx'
import AgentActivityStrip, { MobileActivitySummary, MobileActivitySheet } from './components/AgentActivityStrip.jsx'
import { useIsMobile } from './hooks/useIsMobile.js'
import { agentPresence } from './presence.js'
import { isHostedMachine } from './machines.js'
import AuthView from './components/AuthView.jsx'
import ChatView from './components/ChatView.jsx'
import DeviceApprovalsDialog from './components/DeviceApprovalsDialog.jsx'
import JoinChannelView from './components/JoinChannelView.jsx'
import { readJoinToken } from './joinToken.js'
import ShareView from './components/ShareView.jsx'
import { readShareToken } from './shareToken.js'
import { applyTheme, loadTheme } from './theme.js'
import { MachinesView } from './components/MachinesView.jsx'
const OnboardingView = lazy(() => import('./components/OnboardingView.jsx'))
import OnboardingTour from './components/OnboardingTour.jsx'
import TasksView from './components/TasksView.jsx'
import UserMenu from './components/UserMenu.jsx'
import UnreadMentionsMenu from './components/UnreadMentionsMenu.jsx'
import { useUnread } from './hooks/useUnread.js'
import { useActivityBoard } from './hooks/useActivityBoard.js'
import { I18nProvider, useI18n } from './i18n.jsx'

export default function App() {
  return <I18nProvider><AuthGate /></I18nProvider>
}

// 设备授权链接（/device?code=ABCD-1234）携带 userCode：登录后自动打开授权弹窗
// 并预填该码，一键批准，无需手动找「设备授权」入口。模块级读取（StrictMode 下
// 组件初始化函数会双调用），读后立即从 URL 移除参数，刷新不再重复弹出。
function readDeviceCode() {
  const url = new URL(window.location.href)
  const code = (url.searchParams.get('code') || '').trim().toUpperCase()
  if (code) {
    url.searchParams.delete('code')
    const query = url.searchParams.toString()
    window.history.replaceState(null, '', url.pathname + (query ? `?${query}` : '') + url.hash)
  }
  return code
}
const INITIAL_DEVICE_CODE = readDeviceCode()
// 邀请链接 /app/join/<token>：模块级读取，登录/注册完成后仍停留在该地址，
// AuthGate 认证通过后直接渲染加入页。
const INITIAL_JOIN_TOKEN = readJoinToken()
// 只读分享链接 /app/share/<token>：同样模块级读取；登录后渲染只读会话页，
// 不进入工作台（分享不授予成员资格）。
const INITIAL_SHARE_TOKEN = readShareToken()

// Session gate: the workspace (and its SSE streams) only mounts after the
// server confirms a session. Any later 401 drops back to the sign-in screen.
function AuthGate() {
  const { t } = useI18n()
  const [state, setState] = useState({ status: 'checking', user: null })

  useEffect(() => {
    let active = true
    api('/api/auth/me')
      .then((data) => {
        if (!active) return
        const user = data?.user || data
        setState(user?.id ? { status: 'ready', user } : { status: 'login', user: null })
      })
      .catch(() => { if (active) setState({ status: 'login', user: null }) })
    return () => { active = false }
  }, [])

  useEffect(() => {
    function onUnauthorized() { setState({ status: 'login', user: null }) }
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
  }, [])

  if (state.status === 'checking') {
    return <div className="app-shell"><div className="empty-state"><strong>{t('Checking session…')}</strong></div></div>
  }
  if (state.status === 'login') {
    return <AuthView onAuthenticated={(user, meta) => setState({ status: 'ready', user, freshSignup: Boolean(meta?.freshSignup) })} />
  }
  if (INITIAL_JOIN_TOKEN) {
    return <JoinChannelView token={INITIAL_JOIN_TOKEN} onDone={() => window.location.assign(import.meta.env.BASE_URL || '/app/')} />
  }
  if (INITIAL_SHARE_TOKEN) {
    return <ShareView token={INITIAL_SHARE_TOKEN} currentUser={state.user} />
  }
  return <Workspace currentUser={state.user} freshSignup={state.freshSignup} onLogout={() => setState({ status: 'login', user: null })} />
}

function MobileCreateMenu({ onCreateChannel, onCreateMachine, onCreateAgent }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const root = useRef(null)
  const trigger = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    function dismiss(event) { if (!root.current?.contains(event.target)) setOpen(false) }
    function escape(event) {
      if (event.key !== 'Escape') return
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  return <div className="mobile-create" ref={root}>
    <button type="button" ref={trigger} className="mobile-create-trigger" aria-label={t('Create new')}
      aria-expanded={open} aria-controls={open ? 'mobile-create-actions' : undefined} onClick={() => setOpen(!open)}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
    </button>
    {open && <div className="mobile-create-actions" id="mobile-create-actions">
      {[[t('New group chat'), onCreateChannel], [t('Add agent'), onCreateAgent], [t('Add machine'), onCreateMachine]].map(([label, action]) => (
        <button type="button" key={label} onClick={() => { setOpen(false); action() }}>{label}</button>
      ))}
    </div>}
  </div>
}

function useMobileChatViewport(enabled) {
  const shellRef = useRef(null)
  useLayoutEffect(() => {
    const shell = shellRef.current
    const viewport = window.visualViewport
    if (!enabled || !shell || !viewport) return undefined

    let frame = 0
    let settleTimer = 0
    let settleTimerLate = 0
    let width = 0
    // 参照高度：当前宽度下见过的最大可视高度。单调不减——键盘动画途中或
    // 焦点过渡期的中间值不会污染参照（旧 restingHeight 在 blur 早于键盘收
    // 起时可能锁住中间高度，导致之后键盘再也识别不出、安全区留白收不回）。
    let referenceHeight = 0
    let keyboardOpen = false
    function clearGeometry() {
      shell.style.removeProperty('--chat-viewport-height')
      shell.style.removeProperty('--chat-viewport-top')
      shell.removeAttribute('data-chat-keyboard')
    }
    function measure() {
      frame = 0
      // 捏合缩放时让浏览器自行平移，不把缩放造成的高度变化当成软键盘。
      if (Math.abs(viewport.scale - 1) > 0.02 || viewport.height <= 0) {
        clearGeometry()
        return
      }
      const layout = document.documentElement
      const height = Math.floor(viewport.height)
      if (width !== layout.clientWidth) {
        // 旋转/分屏改变宽度：参照系重来。
        width = layout.clientWidth
        referenceHeight = height
        keyboardOpen = false
      }
      referenceHeight = Math.max(referenceHeight, height, layout.clientHeight)
      const focused = document.activeElement
      const editing = Boolean(focused?.matches('textarea, input, [contenteditable="true"]') && shell.contains(focused))
      // 高度始终跟随真实可视区；阈值只用于区分键盘与地址栏，决定是否预留底部安全区。
      keyboardOpen = (editing || keyboardOpen) && referenceHeight - height > 120
      shell.style.setProperty('--chat-viewport-height', `${height}px`)
      // 壳是 fixed，使用相对布局视口的 offsetTop，不叠加文档滚动量。
      shell.style.setProperty('--chat-viewport-top', `${Math.max(0, viewport.offsetTop)}px`)
      shell.toggleAttribute('data-chat-keyboard', keyboardOpen)
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    function onFocusChange() {
      schedule()
      clearTimeout(settleTimer)
      clearTimeout(settleTimerLate)
      // iOS 焦点事件常早于键盘动画；动画结束后再补读一次。
      settleTimer = setTimeout(schedule, 350)
      // 三方输入法/慢动画可能超过 350ms，再补一刀兜底。
      settleTimerLate = setTimeout(schedule, 800)
    }
    measure()
    viewport.addEventListener('resize', schedule)
    viewport.addEventListener('scroll', schedule)
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, { passive: true })
    shell.addEventListener('focusin', onFocusChange)
    shell.addEventListener('focusout', onFocusChange)
    return () => {
      viewport.removeEventListener('resize', schedule)
      viewport.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule)
      shell.removeEventListener('focusin', onFocusChange)
      shell.removeEventListener('focusout', onFocusChange)
      cancelAnimationFrame(frame)
      clearTimeout(settleTimer)
      clearTimeout(settleTimerLate)
      clearGeometry()
    }
  }, [enabled])
  return shellRef
}

// 视口诊断浮层：?vpdebug=1 开启（sessionStorage 记住，刷新不丢），?vpdebug=0 关闭。
// 排查手机软键盘布局时实时显示 visualViewport / clientHeight / 键盘标记，截图即可回传现场。
function readVpDebug() {
  try {
    const params = new URLSearchParams(window.location.search)
    if (params.get('vpdebug') === '1') { sessionStorage.setItem('vpdebug', '1'); return true }
    if (params.get('vpdebug') === '0') { sessionStorage.removeItem('vpdebug'); return false }
    return sessionStorage.getItem('vpdebug') === '1'
  } catch { return false }
}

function ViewportDebug({ shellRef }) {
  const [stats, setStats] = useState(null)
  // 调试模式把我们的页面区域染成荧光绿：空白带变绿=我们的地盘（高度跟踪漏了），
  // 保持灰色=键盘/浏览器系统区域（页面管不着）。一张截图即可归因。
  useEffect(() => {
    document.body.classList.add('vpdebug')
    return () => document.body.classList.remove('vpdebug')
  }, [])
  useEffect(() => {
    const id = setInterval(() => {
      const vv = window.visualViewport
      const shell = shellRef.current
      setStats({
        vvH: vv ? Math.round(vv.height) : -1,
        vvTop: vv ? Math.round(vv.offsetTop) : -1,
        scale: vv ? vv.scale.toFixed(3) : '-',
        docH: document.documentElement.clientHeight,
        kb: shell?.hasAttribute('data-chat-keyboard') ? 1 : 0,
        varH: shell?.style.getPropertyValue('--chat-viewport-height') || '-',
        ae: document.activeElement?.tagName || '-',
      })
    }, 300)
    return () => clearInterval(id)
  }, [shellRef])
  if (!stats) return null
  return (
    <div aria-hidden="true" style={{ position: 'fixed', zIndex: 9999, top: 2, left: 2, pointerEvents: 'none',
      background: 'rgb(0 0 0 / 72%)', color: '#7fff7f', font: '10px/1.6 ui-monospace, monospace',
      padding: '3px 6px', borderRadius: 4, whiteSpace: 'pre' }}>
      {`vvH ${stats.vvH} top ${stats.vvTop} x${stats.scale} docH ${stats.docH}\nkb ${stats.kb} var ${stats.varH} ae ${stats.ae}`}
    </div>
  )
}

function Workspace({ currentUser, freshSignup, onLogout }) {
  const isMobile = useIsMobile()
  const vpDebug = useState(readVpDebug)[0]
  const { language, t } = useI18n()
  // 主题偏好本地持久化；applyTheme 同步 <html data-theme> 与存储。
  const [theme, setTheme] = useState(loadTheme)
  // 注册成功直接进入新手引导；老用户登录仍落在聊天页。
  const [activeView, setActiveView] = useState(freshSignup ? 'onboarding' : 'chat')
  // 用户菜单「新手引导」入口：递增信号让虚框引导清记忆从头开始。
  const [tourSignal, setTourSignal] = useState(0)
  const [channels, setChannels] = useState([])
  const [agents, setAgents] = useState([])
  const [computers, setComputers] = useState([])
  const [selectedChannelId, setSelectedChannelId] = useState(null)
  // 任务中心跳转意图：{channelId, taskNumber, nonce}，ChatView 消费后清空。
  const [taskJump, setTaskJump] = useState(null)
  // 手机端聊天页开关：false=会话列表首页，true=聊天页（隐藏底部导航）。
  // PC 端不消费该状态，展示不受影响。
  const [mobileChatOpen, setMobileChatOpen] = useState(false)
  const chatOpen = activeView === 'chat' && mobileChatOpen
  const shellRef = useMobileChatViewport(isMobile && chatOpen)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  // 轮询连续失败说明浏览器到服务端的网络路径挂起（服务端可能完全正常），
  // 顶栏横幅把原本被静默吞掉的故障显式告知用户。
  const [netDown, setNetDown] = useState(false)
  const pollFails = useRef(0)
  const [focusKey, setFocusKey] = useState(0)
  const [activityAgentId, setActivityAgentId] = useState(null)
  // Sidebar "+" shortcuts jump to the resource page and auto-open its create
  // dialog once; the flag is consumed by the target view on mount.
  const [pendingCreate, setPendingCreate] = useState(null)
  // 设备授权链接带入的 userCode：登录后自动弹授权窗（预填+高亮匹配请求）。
  const [deviceCode, setDeviceCode] = useState(INITIAL_DEVICE_CODE)
  const channelRequest = useRef(0)
  const activity = useActivityBoard()
  const unread = useUnread()
  const [openMention, setOpenMention] = useState(null)
  const mentionNonce = useRef(0)
  function goToMention(item) {
    setActiveView('chat')
    setMobileChatOpen(true)
    setOpenMention({ ...item, nonce: ++mentionNonce.current })
  }
  // 被“删除”的私聊按用户本地隐藏；新消息到达（messageCount 变化）或再次发起会话时恢复。
  const hiddenDmsKey = `agora-hidden-dms:${currentUser.id}`
  const [hiddenDms, setHiddenDms] = useState(() => {
    try { return JSON.parse(localStorage.getItem(hiddenDmsKey)) || {} } catch { return {} }
  })
  const hiddenDmsRef = useRef(hiddenDms)
  const persistHiddenDms = useCallback((next) => {
    hiddenDmsRef.current = next
    setHiddenDms(next)
    try { localStorage.setItem(hiddenDmsKey, JSON.stringify(next)) } catch { /* 存储不可用时仅本次会话生效 */ }
  }, [hiddenDmsKey])
  const hideDm = useCallback((agentId, entry) => {
    persistHiddenDms({ ...hiddenDmsRef.current, [agentId]: entry })
  }, [persistHiddenDms])
  const unhideDm = useCallback((agentId) => {
    if (!hiddenDmsRef.current[agentId]) return
    const next = { ...hiddenDmsRef.current }
    delete next[agentId]
    persistHiddenDms(next)
  }, [persistHiddenDms])

  const loadChannels = useCallback(async () => {
    const requestId = ++channelRequest.current
    const data = await api('/api/channels')
    if (requestId === channelRequest.current) {
      setChannels(data.channels)
      const hidden = hiddenDmsRef.current
      if (Object.keys(hidden).length) {
        const next = { ...hidden }
        let changed = false
        for (const channel of data.channels) {
          if (channel.kind !== 'dm' || !channel.peer) continue
          const entry = hidden[channel.peer.id]
          if (entry && (channel.id !== entry.channelId || channel.messageCount !== entry.messageCount)) {
            delete next[channel.peer.id]
            changed = true
          }
        }
        if (changed) persistHiddenDms(next)
      }
      setSelectedChannelId((current) => {
        const existing = data.channels.find((channel) => channel.id === current && channel.kind !== 'thread')
        return existing?.id || data.channels.find((channel) => channel.kind !== 'thread')?.id || null
      })
    }
    return data.channels
  }, [persistHiddenDms])

  const loadAgents = useCallback(async () => {
    const data = await api('/api/agents')
    setAgents(data.agents)
    return data.agents
  }, [])

  const loadComputers = useCallback(async () => {
    const data = await api('/api/computers')
    setComputers(data.computers)
    return data.computers
  }, [])

  const loadResources = useCallback(async () => {
    const [nextAgents, nextComputers] = await Promise.all([loadAgents(), loadComputers()])
    return { agents: nextAgents, computers: nextComputers }
  }, [loadAgents, loadComputers])

  const refreshWorkspace = useCallback(async () => {
    const [resources] = await Promise.all([loadResources(), loadChannels()])
    return resources
  }, [loadChannels, loadResources])

  useEffect(() => {
    let active = true
    async function initialize() {
      try {
        await Promise.all([loadChannels(), loadResources()])
      } catch (reason) {
        if (active) setError(reason.message)
      } finally {
        if (active) setLoading(false)
      }
    }
    void initialize()
    const interval = setInterval(async () => {
      const results = await Promise.allSettled([loadResources(), loadChannels()])
      if (results.some((result) => result.status === 'rejected')) {
        pollFails.current += 1
        // 连续两轮失败才判定网络挂起，避免单次瞬态抖动误报。
        if (pollFails.current >= 2) setNetDown(true)
      } else {
        pollFails.current = 0
        setNetDown(false)
      }
    }, 10_000)
    return () => {
      active = false
      clearInterval(interval)
    }
  }, [loadChannels, loadResources])

  const handleServerEvent = useCallback((type, data) => {
    if (type === 'machine.status') {
      setComputers((current) => {
        if (data.deleted) return current.filter((computer) => computer.id !== data.id)
        const exists = current.some((computer) => computer.id === data.id)
        return exists
          ? current.map((computer) => computer.id === data.id ? { ...computer, ...data } : computer)
          : [...current, data]
      })
      return
    }
    setAgents((current) => current.map((agent) => {
      if (agent.id !== data.agentId) return agent
      if (type === 'agent.status') {
        return { ...agent, ...data }
      }
      return { ...agent, activity: data }
    }))
  }, [])

  async function addMachine(data) {
    setComputers((current) => [...current.filter((computer) => computer.id !== data.computer.id), data.computer])
    return data
  }

  async function updateMachine(id, draft) {
    const data = await api(`/api/computers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(draft),
    })
    setComputers((current) => current.map((computer) => computer.id === id ? data.computer : computer))
    return data
  }

  async function deleteMachine(id) {
    await api(`/api/computers/${encodeURIComponent(id)}`, { method: 'DELETE' })
    setComputers((current) => current.filter((computer) => computer.id !== id))
  }

  async function openDm(agentId) {
    setError('')
    try {
      const data = await api(`/api/agents/${encodeURIComponent(agentId)}/dm`, { method: 'POST' })
      unhideDm(agentId)
      await loadChannels()
      setSelectedChannelId(data.channel.id)
      setActiveView('chat')
      setMobileChatOpen(true)
      setFocusKey((value) => value + 1)
    } catch (reason) {
      setError(reason.message)
    }
  }

  // Jumping from a queued delivery lands in the channel that owns the work. A
  // thread backlog item resolves to its parent channel, which is what the
  // sidebar can actually select.
  const openActivityChannel = useCallback(async (channelId) => {
    if (!channelId) return
    setActivityAgentId(null)
    setActiveView('chat')
    setMobileChatOpen(true)
    const known = channels.find((channel) => channel.id === channelId)
    if (known) {
      setSelectedChannelId(channelId)
      return
    }
    const loaded = await loadChannels().catch(() => [])
    if (loaded.some((channel) => channel.id === channelId)) setSelectedChannelId(channelId)
  }, [channels, loadChannels])

  const openActivityDm = async (agentId) => {
    setActivityAgentId(null)
    await openDm(agentId)
  }

  const closeActivity = useCallback(() => setActivityAgentId(null), [])

  const startCreateAgent = useCallback(() => {
    setPendingCreate('agent')
    setActiveView('agents')
  }, [])
  const startCreateMachine = useCallback(() => {
    setPendingCreate('machine')
    setActiveView('machines')
  }, [])
  const consumePendingCreate = useCallback(() => setPendingCreate(null), [])

  const refreshActivity = useCallback(() => {
    activity.refresh()
    loadResources().catch(() => {})
  }, [activity, loadResources])

  const activitySummary = activity.agents.find((agent) => agent.id === activityAgentId) || null
  const [activitySheet, setActivitySheet] = useState(false)
  const closeActivitySheet = () => setActivitySheet(false)
  useEffect(() => { setActivitySheet(false) }, [activeView, isMobile, mobileChatOpen])
  const resourceView = activeView === 'agents' || activeView === 'machines'
  const visibleComputers = computers.filter((computer) => !isHostedMachine(computer))
  const resourceHeader = isMobile && resourceView ? (
    <header className="mobile-resource-header">
      <h1>{t('Resources')}</h1>
      <div className="mobile-resource-tabs" role="group" aria-label={t('Resources')}>
        {[
          ['agents', 'Agents', agents.length, agents.filter((agent) => !agentPresence(agent).offline).length],
          ['machines', 'Machines', visibleComputers.length, visibleComputers.filter((computer) => computer.online ?? computer.status === 'online').length]
        ].map(([view, label, total, online]) => (
          <button key={view} type="button" data-tour={view} aria-pressed={activeView === view} onClick={() => setActiveView(view)}>
            <span><strong>{t(label)}</strong><b>{total}</b></span>
            <small><i className={`status-dot ${online ? 'active' : 'offline'}`} aria-hidden="true" />{t('Online')} {online}</small>
          </button>
        ))}
      </div>
      <div className="mobile-resource-add">
        <button type="button" data-tour="agent-add" className="secondary-action" onClick={startCreateAgent}>＋ {t('Add agent')}</button>
        <button type="button" data-tour="machine-add" className="secondary-action" onClick={startCreateMachine}>＋ {t('Add machine')}</button>
      </div>
      {activity.available && <MobileActivitySummary counts={activity.counts} onOpen={() => setActivitySheet(true)} />}
    </header>
  ) : null

  return (
    <div ref={shellRef} className={chatOpen ? 'app-shell mobile-chat-open' : 'app-shell'}>
      {vpDebug && <ViewportDebug shellRef={shellRef} />}
      <header className="app-topbar">
        <a className="brand brand-home" href="/" title={t('Back to homepage')}><img className="brand-mark" src={`${import.meta.env.BASE_URL}agora-mark.png`} alt="" /><div><strong>Agora</strong><span>{t('Manage your agents')}</span></div></a>
        <nav className="view-nav" aria-label={t('Workspace views')}>
          <button type="button" className={activeView === 'chat' ? 'selected' : ''} onClick={() => { setActiveView('chat'); setMobileChatOpen(false) }}>{t('Chat')}</button>
          <button type="button" className={activeView === 'tasks' ? 'selected' : ''} onClick={() => setActiveView('tasks')}>{t('Tasks')}</button>
          {isMobile ? (
            <button type="button" data-tour="resources" className={resourceView ? 'selected' : ''} onClick={() => { if (!resourceView) setActiveView('agents') }}>{t('Resources')}</button>
          ) : <>
            <button type="button" data-tour="machines" className={activeView === 'machines' ? 'selected' : ''} onClick={() => setActiveView('machines')}>{t('Machines')}</button>
            <button type="button" data-tour="agents" className={activeView === 'agents' ? 'selected' : ''} onClick={() => setActiveView('agents')}>{t('Agents')}</button>
          </>}
        </nav>
        <div className="topbar-actions">
          {isMobile && activeView === 'chat' && !mobileChatOpen && !loading && <MobileCreateMenu
            onCreateChannel={() => setPendingCreate('channel')} onCreateAgent={startCreateAgent} onCreateMachine={startCreateMachine} />}
          <UserMenu user={currentUser} onLogout={onLogout} theme={theme} onThemeChange={(next) => setTheme(applyTheme(next))}
            onOpenSettings={() => setActiveView('settings')} onOpenOnboarding={() => setTourSignal((value) => value + 1)} />
          <UnreadMentionsMenu mentions={unread.mentions} total={unread.total} onOpenMention={goToMention} />
        </div>
      </header>
      {netDown && (
        <div className="app-error error-banner" role="alert">
          {t('Network requests keep failing. The server may be fine, but this device’s network path is stalled. Check your network or endpoint security software, then refresh the page.')}
        </div>
      )}
      {!isMobile && activity.available && (
        <AgentActivityStrip agents={activity.agents} counts={activity.counts} thresholds={activity.thresholds}
          nowMs={activity.nowMs} collapsed={activity.collapsed} connection={activity.connection}
          onToggleCollapsed={activity.setCollapsed}
          onOpenAgent={setActivityAgentId}
          onOpenWaiting={() => setActivityAgentId(activity.agents.find((agent) => (agent.waitingHuman?.count ?? 0) > 0)?.id || null)}
          onOpenAttention={() => setActivityAgentId(activity.attention[0]?.agentId || activity.agents[0]?.id || null)} />
      )}
      {error && <div className="app-error error-banner" role="alert">{error}<button onClick={() => setError('')} aria-label={t('Dismiss error')}>×</button></div>}
      <div className="app-content">
        {loading ? <div className="empty-state"><strong>{t('Loading workspace…')}</strong></div> : activeView === 'chat' ? (
          <ChatView channels={channels} agents={agents} boardAgents={activity.board.generatedAt ? activity.agents : null} boardNowMs={activity.nowMs} computers={computers} currentUser={currentUser}
            taskJump={taskJump} onTaskJumpConsumed={() => setTaskJump(null)}
            onBackToTaskCenter={() => setActiveView('tasks')}
            selectedChannelId={selectedChannelId} onSelectChannel={setSelectedChannelId}
            onOpenDm={openDm} onCreateAgent={startCreateAgent} onCreateMachine={startCreateMachine}
            loadChannels={loadChannels} onAgentEvent={handleServerEvent} focusKey={focusKey}
            hiddenDms={hiddenDms} onHideDm={hideDm}
            unread={unread} openMention={openMention}
            mobileChatOpen={mobileChatOpen} onMobileChatOpen={setMobileChatOpen}
            autoOpenCreate={pendingCreate === 'channel'} onCreateConsumed={consumePendingCreate}
            activitySummary={isMobile && activity.available && <MobileActivitySummary counts={activity.counts} onOpen={() => setActivitySheet(true)} />} />
        ) : activeView === 'tasks' ? (
          <TasksView agents={agents} currentUser={currentUser} tasksRevision={0} onOpenTask={(task) => {
            // 任务中心跳转：选中频道并进聊天页，ChatView 负责打开任务详情面板。
            setActiveView('chat')
            setSelectedChannelId(task.channelId)
            setMobileChatOpen(true)
            setTaskJump({ channelId: task.channelId, taskNumber: task.taskNumber, nonce: Date.now() })
          }} />
        ) : activeView === 'onboarding' ? (
          <Suspense fallback={<div className="empty-state"><strong>{t('Loading…')}</strong></div>}>
            <OnboardingView computers={computers} onChanged={refreshWorkspace}
              onOpenChannel={(channelId) => {
                if (channelId) setSelectedChannelId(channelId)
                setActiveView('chat')
                setMobileChatOpen(true)
                setFocusKey((value) => value + 1)
              }}
              onSkip={() => setActiveView('chat')} />
          </Suspense>
        ) : activeView === 'agents' ? (
          <AgentsView agents={agents} computers={computers} onOpenDm={openDm} boardAgents={activity.board.generatedAt ? activity.agents : null}
            autoOpenCreate={pendingCreate === 'agent'} onCreateConsumed={consumePendingCreate}
            mobileHeader={resourceHeader} onViewMachines={() => setActiveView('machines')}
            onRefresh={refreshWorkspace} onServerEvent={handleServerEvent} />
        ) : activeView === 'settings' ? (
          <Suspense fallback={<div className="empty-state"><strong>{t('Loading…')}</strong></div>}>
            <AdminSettingsView currentUser={currentUser} />
          </Suspense>
        ) : (
          <MachinesView machines={visibleComputers} onCreate={addMachine} onUpdate={updateMachine}
            onDelete={deleteMachine} onViewAgents={() => setActiveView('agents')} onServerEvent={handleServerEvent}
            mobileHeader={resourceHeader} autoOpenCreate={pendingCreate === 'machine'} onCreateConsumed={consumePendingCreate} />
        )}
      </div>
      {/* 聊天页（会话列表与聊天窗口）与资源页都可打开活动动作单。 */}
      {isMobile && activity.available && activitySheet && (resourceView || activeView === 'chat') && (
        <MobileActivitySheet activity={activity} onClose={closeActivitySheet}
          onOpenAgent={(id) => { closeActivitySheet(); setActivityAgentId(id) }} />
      )}
      {activityAgentId && (
        <AgentActivityDrawer key={activityAgentId} agentId={activityAgentId} summary={activitySummary} nowMs={activity.nowMs}
          thresholds={activity.thresholds} currentUser={currentUser}
          onClose={closeActivity}
          onOpenChannel={openActivityChannel}
          onOpenDm={openActivityDm}
          onAck={activity.ack}
          onMute={activity.mute}
          onChanged={refreshActivity} />
      )}
      {deviceCode && <DeviceApprovalsDialog initialCode={deviceCode} onClose={() => setDeviceCode('')} />}
      <OnboardingTour computers={computers} agents={agents} currentUser={currentUser}
        activeView={activeView} onNavigate={setActiveView} restartSignal={tourSignal} />
    </div>
  )
}
