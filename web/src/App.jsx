import { useCallback, useEffect, useRef, useState } from 'react'
import './App.css'
import { api } from './api.js'
import { UNAUTHORIZED_EVENT } from './authToken.js'
import AdminSettingsView from './components/AdminSettingsView.jsx'
import AgentsView from './components/AgentsView.jsx'
import AgentActivityDrawer from './components/AgentActivityDrawer.jsx'
import AgentActivityStrip from './components/AgentActivityStrip.jsx'
import AuthView from './components/AuthView.jsx'
import ChatView from './components/ChatView.jsx'
import DeviceApprovalsDialog from './components/DeviceApprovalsDialog.jsx'
import JoinChannelView from './components/JoinChannelView.jsx'
import { readJoinToken } from './joinToken.js'
import { applyTheme, loadTheme } from './theme.js'
import { MachinesView } from './components/MachinesView.jsx'
import OnboardingView from './components/OnboardingView.jsx'
import OnboardingTour from './components/OnboardingTour.jsx'
import RemindersView from './components/RemindersView.jsx'
import UserMenu from './components/UserMenu.jsx'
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
  return <Workspace currentUser={state.user} freshSignup={state.freshSignup} onLogout={() => setState({ status: 'login', user: null })} />
}

function Workspace({ currentUser, freshSignup, onLogout }) {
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
  // 手机端聊天页开关：false=会话列表首页，true=聊天页（隐藏底部导航）。
  // PC 端不消费该状态，展示不受影响。
  const [mobileChatOpen, setMobileChatOpen] = useState(false)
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

  return (
    <div className={mobileChatOpen ? 'app-shell mobile-chat-open' : 'app-shell'}>
      <header className="app-topbar">
        <div className="brand"><img className="brand-mark" src={`${import.meta.env.BASE_URL}agora-mark.png`} alt="" /><div><strong>Agora</strong><span>{t('Manage your agents')}</span></div></div>
        <nav className="view-nav" aria-label={t('Workspace views')}>
          <button type="button" className={activeView === 'chat' ? 'selected' : ''} onClick={() => { setActiveView('chat'); setMobileChatOpen(false) }}>{t('Chat')}</button>
          <button type="button" className={activeView === 'reminders' ? 'selected' : ''} onClick={() => setActiveView('reminders')}>{t('Reminders')}</button>
          <button type="button" data-tour="machines" className={activeView === 'machines' ? 'selected' : ''} onClick={() => setActiveView('machines')}>{t('Machines')}</button>
          <button type="button" data-tour="agents" className={activeView === 'agents' ? 'selected' : ''} onClick={() => setActiveView('agents')}>{t('Agents')}</button>
          {currentUser?.role === 'admin' && (
            <button type="button" className={activeView === 'settings' ? 'selected' : ''} onClick={() => setActiveView('settings')}>{t('Settings')}</button>
          )}
        </nav>
        {/* 主题切换占原语言位；语言切换收进账号菜单（设备授权下方）。 */}
        <select className="theme-switch" aria-label={t('Theme')} value={theme}
          onChange={(event) => setTheme(applyTheme(event.target.value))}>
          <option value="warm">{t('Warm Orange')}</option>
          <option value="dark">{t('Midnight Black')}</option>
          <option value="blue">{t('Tech Blue')}</option>
        </select>
        <UserMenu user={currentUser} onLogout={onLogout} onOpenSettings={() => setActiveView('settings')}
          onOpenOnboarding={() => setTourSignal((value) => value + 1)} />
      </header>
      {netDown && (
        <div className="app-error error-banner" role="alert">
          {t('Network requests keep failing. The server may be fine, but this device’s network path is stalled. Check your network or endpoint security software, then refresh the page.')}
        </div>
      )}
      {activity.available && (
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
          <ChatView channels={channels} agents={agents} boardAgents={activity.agents} boardNowMs={activity.nowMs} computers={computers} currentUser={currentUser}
            selectedChannelId={selectedChannelId} onSelectChannel={setSelectedChannelId}
            onOpenDm={openDm} onCreateAgent={startCreateAgent} onCreateMachine={startCreateMachine}
            loadChannels={loadChannels} onAgentEvent={handleServerEvent} focusKey={focusKey}
            hiddenDms={hiddenDms} onHideDm={hideDm}
            mobileChatOpen={mobileChatOpen} onMobileChatOpen={setMobileChatOpen} />
        ) : activeView === 'reminders' ? (
          <RemindersView agents={agents} />
        ) : activeView === 'onboarding' ? (
          <OnboardingView computers={computers} onChanged={refreshWorkspace}
            onOpenChannel={(channelId) => {
              if (channelId) setSelectedChannelId(channelId)
              setActiveView('chat')
              setMobileChatOpen(true)
              setFocusKey((value) => value + 1)
            }}
            onSkip={() => setActiveView('chat')} />
        ) : activeView === 'agents' ? (
          <AgentsView agents={agents} computers={computers} onOpenDm={openDm} boardAgents={activity.agents}
            autoOpenCreate={pendingCreate === 'agent'} onCreateConsumed={consumePendingCreate}
            onRefresh={refreshWorkspace} onServerEvent={handleServerEvent} />
        ) : activeView === 'settings' ? (
          <AdminSettingsView currentUser={currentUser} />
        ) : (
          <MachinesView machines={computers} onCreate={addMachine} onUpdate={updateMachine}
            onDelete={deleteMachine} onViewAgents={() => setActiveView('agents')} onServerEvent={handleServerEvent}
            autoOpenCreate={pendingCreate === 'machine'} onCreateConsumed={consumePendingCreate} />
        )}
      </div>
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
