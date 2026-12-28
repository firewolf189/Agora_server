import { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { withToken } from '../authToken.js'
import { isHostedMachine, machineRows, versionNewer, upgradeState } from '../machines.js'
import UpgradeProgressSteps from './UpgradeProgressSteps.jsx'
import { activityAgentFor, activityPresence, agentDisplayName } from '../presence.js'
import { activitySubtitle } from '../activityFormat.js'
import { runtimeLabel } from '../runtimes.js'
import { useI18n } from '../i18n.jsx'
import { watchSSE, createReconnectBackoff } from '../sse.js'
import AddAgentDialog from './AddAgentDialog.jsx'
import RemindersPanel from './RemindersPanel.jsx'
import Avatar from './Avatar.jsx'
import { agentAvatarSrc, machineAvatarSrc } from '../avatars.js'

function formatTime(value, language, t) {
  if (!value) return t('Never')
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(language)
}

function machineLabel(machine, t) {
  if (machine.status === 'waiting_attach') return t('Waiting for attach')
  if (machine.status === 'connecting') return t('Daemon connecting')
  return machine.online ? t('Online') : t('Offline')
}

// 升级进度步骤清单见 UpgradeProgressSteps（与 MachinesView 卡片共用）。

export default function AgentsView({ agents, computers, onOpenDm, onRefresh, onServerEvent, autoOpenCreate = false, onCreateConsumed, boardAgents = null, mobileHeader, onViewMachines }) {
  const { language, t } = useI18n()
  const allMachines = machineRows(agents, computers)
  const machines = allMachines.filter((machine) => !isHostedMachine(machine))
  const hostedAgents = allMachines.filter(isHostedMachine).flatMap((machine) => machine.agents)
  const compact = Boolean(mobileHeader)
  const creationMachines = compact
    ? machines.filter((computer) => computer.runtimes?.length && computer.status !== 'waiting_attach')
    : machines
  const canCreate = creationMachines.length > 0
  const [selection, setSelection] = useState(null)
  const [dialog, setDialog] = useState(autoOpenCreate && canCreate ? 'agent' : null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [eventsLive, setEventsLive] = useState(false)
  // 每台机器的升级进度/终态（SSE machine.upgrade 推送，machineId 键控）。
  const [upgrades, setUpgrades] = useState({})
  // watchdog 判定 SSE 僵尸后递增以重建连接。
  const [sseKey, setSseKey] = useState(0)
  // 重建退避状态：服务端吃紧时避免「判死→立即重建」自激。
  const reconnect = useRef(createReconnectBackoff())
  const selectedAgent = selection?.type === 'agent'
    ? agents.find((agent) => agent.id === selection.id) || null
    : null
  const selectedMachine = selectedAgent
    ? allMachines.find((machine) => machine.id === selectedAgent.computerId) || null
    : selection?.type === 'machine'
      ? machines.find((machine) => machine.id === selection.id) || null
      : machines[0] || null
  const presenceFor = (agent) => activityPresence(activityAgentFor(boardAgents, agent.id))
  const selectedBoardAgent = activityAgentFor(boardAgents, selectedAgent?.id)
  const selectedPresence = activityPresence(selectedBoardAgent)

  const [showMachineHint, setShowMachineHint] = useState(false)
  useEffect(() => {
    if (!autoOpenCreate) return
    if (canCreate) setDialog('agent')
    else if (compact) setShowMachineHint(true)
    onCreateConsumed?.()
  }, [autoOpenCreate, canCreate, compact, onCreateConsumed])

  useEffect(() => {
    const source = new EventSource(withToken('/api/events'))
    let reconnectTimer = null
    source.onopen = () => {
      reconnect.current.reset()
      setEventsLive(true)
    }
    source.onerror = () => setEventsLive(false)
    for (const type of ['agent.status', 'agent.activity', 'machine.status']) {
      source.addEventListener(type, (event) => onServerEvent(type, JSON.parse(event.data)))
    }
    // 升级事件本地消费：不上报 App（其只认 machine.status/agent.*）。
    // 升级成功后 daemon 重连的 machine.status 会自动刷新 daemonVersion。
    source.addEventListener('machine.upgrade', (event) => {
      const payload = JSON.parse(event.data)
      if (payload?.machineId) setUpgrades((current) => ({ ...current, [payload.machineId]: payload }))
    })
    const stopWatch = watchSSE(source, () => {
      reconnectTimer = setTimeout(() => setSseKey((key) => key + 1), reconnect.current.next())
    })
    return () => {
      if (reconnectTimer) clearTimeout(reconnectTimer)
      stopWatch()
    }
  }, [onServerEvent, sseKey])

  async function refresh() {
    setError('')
    try {
      await onRefresh()
    } catch (reason) {
      setError(reason.message)
      throw reason
    }
  }

  async function agentCreated(result) {
    const editing = dialog === 'edit-agent'
    const name = agentDisplayName(result.agent)
    setSelection({ type: 'agent', id: result.agent.id })
    const restartFailed = editing && result.ok === false
    setNotice(restartFailed
      ? result.configSaved
        ? t('@{name}: configuration saved, but the Agent restart failed. The new configuration was kept.', { name })
        : t('@{name}: the Agent could not be stopped, so its previous machine and configuration were kept.', { name })
      : result.restartRequired
        ? t('@{name} was saved. Restart the agent to apply the new runtime configuration.', { name })
        : editing
          ? t('@{name} was updated.', { name })
          : result.startResult?.sent === 1
            ? t('@{name} was created and is waiting for the daemon start acknowledgement.', { name })
            : t('@{name} was created. Use its resource controls to start it when ready.', { name }))
    if (editing && !restartFailed) setDialog(null)
    await refresh()
  }

  async function deleteAgent() {
    if (!selectedAgent || busy) return
    const agent = selectedAgent
    const name = agentDisplayName(agent)
    if (!window.confirm(t('Delete @{name}? It will be removed from every channel.', { name }))) return
    setBusy(`delete:${agent.id}`)
    setError('')
    setNotice('')
    try {
      await api(`/api/agents/${encodeURIComponent(agent.id)}`, { method: 'DELETE' })
      setSelection({ type: 'machine', id: agent.computerId })
      setNotice(t('@{name} was deleted.', { name }))
      await refresh()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusy('')
    }
  }

  async function upgradeMachine() {
    const machine = selectedMachine
    if (!machine || busy) return
    const version = machine.latestVersion
    if (!window.confirm(t('Upgrade to {version}? The daemon will restart and agents on this machine will pause briefly.', { version }))) return
    setBusy(`upgrade:${machine.id}`)
    setError('')
    setNotice('')
    try {
      await api(`/api/computers/${encodeURIComponent(machine.id)}/upgrade`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      // 乐观置为已下发请求（第一步亮起）；后续真实进度由 SSE machine.upgrade 覆盖。
      setUpgrades((current) => ({ ...current, [machine.id]: { phase: 'progress', stage: 'requested', version } }))
      setNotice(t('Upgrade started. Progress will appear here.'))
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusy('')
    }
  }

  async function controlAgent(action) {
    if (!selectedAgent || busy) return
    const agentId = selectedAgent.id
    setBusy(`${action}:${agentId}`)
    setError('')
    setNotice('')
    try {
      const result = await api(`/api/agents/${encodeURIComponent(agentId)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      if (result.ok) {
        setNotice(action === 'start'
          ? t('@{name} is running after the daemon acknowledged its launch.', { name: agentDisplayName(result.agent) })
          : t('@{name} stopped after the daemon acknowledged its shutdown.', { name: agentDisplayName(result.agent) }))
      } else {
        setError(result.agent.lifecycleError || result.operation?.error || t('The Agent operation failed.'))
      }
      await onRefresh()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusy('')
    }
  }

  return (
    <main className={`agents-view${compact ? ' mobile-inventory' : ''}`}>
      {compact ? (selectedAgent ? (
        <button type="button" className="mobile-resource-back text-button" onClick={() => setSelection(null)}>
          <span aria-hidden="true">‹</span> {t('Back to Agents')}
        </button>
      ) : mobileHeader) : <header className="resource-page-header">
        <div><span className="eyebrow">{t('Compute inventory')}</span><h1>{t('Agents')}</h1>
          <p>{t('Machines, runtimes, and the agents that run on them.')}</p></div>
        <div className="resource-page-actions">
          <span className="resource-live"><span className={`status-dot ${eventsLive ? 'live' : 'reconnecting'}`}></span>{eventsLive ? t('Live updates') : t('Polling updates')}</span>
          <button type="button" className="primary-action" data-tour="agent-add" onClick={() => setDialog('agent')} disabled={!machines.length}>{t('Add agent')}</button>
        </div>
      </header>}
      {compact && !canCreate && (showMachineHint || !agents.length) && <div className="mobile-resource-hint" role="status">
        <span>{t('No machine available for a new agent. Add a machine or finish binding one in Machines.')}</span>
        <button type="button" className="text-button" onClick={onViewMachines}>{t('Open Machines')}</button>
      </div>}
      {error && <div className="error-banner resource-error" role="alert">{error}<button type="button" onClick={() => setError('')} aria-label={t('Dismiss resource error')}>×</button></div>}
      {notice && <div className="resource-notice" role="status">{notice}<button type="button" onClick={() => setNotice('')} aria-label={t('Dismiss resource notice')}>×</button></div>}
      {compact && !selectedAgent ? <section className="mobile-inventory-list" aria-label={t('Agents')}>
        {agents.map((agent) => {
          const machine = machines.find((item) => item.id === (agent.computerId || 'local'))
          const presence = presenceFor(agent)
          return <button className="mobile-flat-row" type="button" key={agent.id}
            onClick={() => { setSelection({ type: 'agent', id: agent.id }); setNotice(''); setError('') }}>
            <Avatar as="span" className="avatar" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />
            <span className="mobile-row-text"><strong>{agentDisplayName(agent)}</strong><small>{machine?.displayName || agent.computerName || machine?.name || t('Unassigned')}</small></span>
            <span className={`agent-state ${presence.tone}`}>{t(presence.label)}</span>
            <span className="mobile-row-chevron" aria-hidden="true" />
          </button>
        })}
        {!agents.length && <p className="empty-nav">{t('No agents yet')}</p>}
      </section> : <div className="resource-workspace">
        {!compact && <aside className="resource-tree-panel">
          <div className="resource-tree-heading"><span>{t('Machines')}</span><b>{machines.length}</b></div>
          <div className="resource-tree" aria-label={t('Machine and agent resources')}>
            {machines.map((machine) => (
              <section className="resource-machine" key={machine.id}>
                <button type="button" className={`resource-machine-row ${!selectedAgent && selectedMachine?.id === machine.id ? 'selected' : ''}`}
                  onClick={() => { setSelection({ type: 'machine', id: machine.id }); setNotice(''); setError('') }}>
                  <span className={`status-dot ${machine.online ? 'active' : machine.status === 'connecting' ? 'connecting' : 'offline'}`}></span>
                  <Avatar as="span" className="avatar" src={machineAvatarSrc(machine)} name={machine.displayName || machine.name} />
                  <span><strong>{machine.displayName || machine.name}</strong><small>{machine.runtimes?.map(runtimeLabel).join(' · ') || machineLabel(machine, t)}</small></span>
                  <b>{machine.agents.length}</b>
                </button>
                <div className="resource-agent-tree">
                  {machine.agents.map((agent) => {
                    const presence = presenceFor(agent)
                    return (
                      <button type="button" key={agent.id} className={`resource-agent-row ${selectedAgent?.id === agent.id ? 'selected' : ''}`}
                        onClick={() => { setSelection({ type: 'agent', id: agent.id }); setNotice(''); setError('') }}>
                        <span className="tree-branch" aria-hidden="true"></span><span className={`status-dot ${presence.tone}`}></span>
                        <Avatar as="span" className="avatar" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />
                        <span><strong>{agentDisplayName(agent)}</strong><small>{runtimeLabel(agent.runtime)} · {t(presence.label)}</small></span>
                      </button>
                    )
                  })}
                  {!machine.agents.length && <p>{t('No agents on this machine.')}</p>}
                </div>
              </section>
            ))}
            {!machines.length && <div className="empty-state"><strong>{t('No machines yet')}</strong><span>{t('Add a machine to connect your first daemon.')}</span></div>}
            {hostedAgents.length > 0 && <section className="resource-machine" aria-label={t('Agents')}>
              <div className="resource-tree-heading"><span>{t('Agents')}</span><b>{hostedAgents.length}</b></div>
              <div className="resource-agent-tree">
                {hostedAgents.map((agent) => {
                  const presence = presenceFor(agent)
                  return <button type="button" key={agent.id} className={`resource-agent-row ${selectedAgent?.id === agent.id ? 'selected' : ''}`}
                    onClick={() => { setSelection({ type: 'agent', id: agent.id }); setNotice(''); setError('') }}>
                    <span className="tree-branch" aria-hidden="true" /><span className={`status-dot ${presence.tone}`} />
                    <Avatar as="span" className="avatar" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />
                    <span><strong>{agentDisplayName(agent)}</strong><small>{runtimeLabel(agent.runtime)} · {t(presence.label)}</small></span>
                  </button>
                })}
              </div>
            </section>}
          </div>
        </aside>}

        <section className="resource-details" aria-label={t('Resource details')}>
          {selectedAgent ? (
            <>
              <header className="resource-detail-header">
                <div className="resource-identity"><Avatar as="span" className="avatar agent-avatar" src={agentAvatarSrc(selectedAgent)}
                  name={agentDisplayName(selectedAgent)} fallback={agentDisplayName(selectedAgent).slice(0, 2).toUpperCase()} />
                  <div><span className="eyebrow">{t('Agent resource')}</span><h2>{agentDisplayName(selectedAgent)}</h2><p>{selectedMachine?.displayName || selectedAgent.computerName || selectedMachine?.name}</p></div></div>
                <span className={`agent-state ${selectedPresence.tone}`}>{t(selectedPresence.label)}</span>
              </header>
              <div className="resource-detail-scroll">
                <div className="resource-action-bar">
                  <button type="button" className="primary-action" onClick={() => controlAgent(selectedAgent.started ? 'stop' : 'start')} disabled={Boolean(busy) || Boolean(selectedAgent.operationId)}>
                    {busy === `start:${selectedAgent.id}` || selectedAgent.lifecycleState === 'starting' ? t('Starting…') : busy === `stop:${selectedAgent.id}` || selectedAgent.lifecycleState === 'stopping' ? t('Stopping…') : selectedAgent.started ? t('Stop agent') : t('Start agent')}
                  </button>
                  <button type="button" className="secondary-action" onClick={() => setDialog('edit-agent')} disabled={Boolean(busy)}>{t('Edit agent')}</button>
                  <button type="button" className="secondary-action" onClick={() => onOpenDm(selectedAgent.id)}>{t('Direct message')}</button>
                  <button type="button" className="resource-danger" onClick={deleteAgent} disabled={Boolean(busy)}>
                    {busy === `delete:${selectedAgent.id}` ? t('Deleting…') : t('Delete agent')}
                  </button>
                </div>
                <section className="detail-section"><h3>{t('Configuration')}</h3><dl className="resource-facts">
                  <div><dt>{t('Runtime')}</dt><dd>{runtimeLabel(selectedAgent.runtime)}</dd></div><div><dt>{t('Model')}</dt><dd>{selectedAgent.model}</dd></div>
                  <div><dt>{t('Machine')}</dt><dd>{selectedMachine?.displayName || selectedAgent.computerName || selectedMachine?.name || t('Unassigned')}</dd></div>
                  <div><dt>{t('Session')}</dt><dd>{selectedAgent.sessionId || t('Created on first runtime session')}</dd></div>
                </dl></section>
                <section className="detail-section"><h3>{t('Description')}</h3><p className="resource-description">{selectedAgent.description || t('No description')}</p></section>
                <section className="detail-section"><h3>{t('Live activity')}</h3><dl className="resource-facts">
                  <div><dt>{t('State')}</dt><dd>{t(selectedPresence.label)}</dd></div>
                  <div><dt>{t('Activity')}</dt><dd>{selectedBoardAgent ? activitySubtitle(selectedBoardAgent, t) : t('No recent activity')}</dd></div>
                  {selectedAgent.lifecycleError && <div><dt>{t('Lifecycle error')}</dt><dd>{selectedAgent.lifecycleError}</dd></div>}
                  <div><dt>{t('Pending deliveries')}</dt><dd>{selectedAgent.pending || 0}</dd></div>
                  <div><dt>{t('Last seen sequence')}</dt><dd>{selectedAgent.lastSeenSeq || 0}</dd></div>
                </dl></section>
                <section className="detail-section"><h3>{t('Scheduled reminders')}</h3>
                  <RemindersPanel key={selectedAgent.id} agentId={selectedAgent.id} agentName={agentDisplayName(selectedAgent)} /></section>
                <p className="resource-footnote">{t('Start and stop complete only after matching daemon acknowledgements. Timeouts, offline machines, and failed launches remain visible as errors.')}</p>
              </div>
            </>
          ) : selectedMachine ? (
            <>
              <header className="resource-detail-header">
                <div className="resource-identity"><Avatar className="avatar" src={machineAvatarSrc(selectedMachine)} name={selectedMachine.displayName || selectedMachine.name} />
                  <div><span className="eyebrow">{t('Machine resource')}</span><h2>{selectedMachine.displayName || selectedMachine.name}</h2><p>{selectedMachine.hostname || t('Hostname not reported')}</p></div></div>
                <span className={`machine-state ${selectedMachine.online ? 'online' : ''}`}>{machineLabel(selectedMachine, t)}</span>
              </header>
              <div className="resource-detail-scroll">
                <section className="detail-section"><h3>{t('Connection')}</h3><dl className="resource-facts">
                  <div><dt>{t('Status')}</dt><dd>{machineLabel(selectedMachine, t)}</dd></div>
                  <div><dt>{t('Operating system')}</dt><dd>{selectedMachine.os || t('Not reported')}</dd></div>
                  <div><dt>{t('agora-computer version')}</dt><dd>{selectedMachine.daemonVersion || t('Not reported')}
                    {(() => {
                      const state = upgrades[selectedMachine.id]
                      if (state?.phase === 'progress') return <UpgradeProgressSteps state={state} t={t} />
                      const newer = !selectedMachine.isCloud && selectedMachine.ready
                        && versionNewer(selectedMachine.latestVersion, selectedMachine.daemonVersion)
                      const { latest } = upgradeState(selectedMachine)
                      return <>
                        {state?.phase === 'done' && state.ok && !newer && <span className="upgrade-done">{t('Upgraded')}</span>}
                        {state?.phase === 'done' && !state.ok && <span className="upgrade-error">{t('Upgrade failed')}{state.error ? `: ${state.error}` : ''}</span>}
                        {newer && <button type="button" className="secondary-action upgrade-button" onClick={upgradeMachine} disabled={Boolean(busy)}>
                          {busy === `upgrade:${selectedMachine.id}` ? t('Upgrading…') : t('Upgrade to {version}', { version: selectedMachine.latestVersion })}
                        </button>}
                        {!newer && latest && state?.phase !== 'done' && <span className="upgrade-latest">{t('Up to date')}</span>}
                      </>
                    })()}
                  </dd></div>
                  <div><dt>{t('Ready at')}</dt><dd>{formatTime(selectedMachine.readyAt, language, t)}</dd></div>
                  <div><dt>{t('Last seen')}</dt><dd>{formatTime(selectedMachine.lastSeenAt, language, t)}</dd></div>
                  <div><dt>{t('Server machine ID')}</dt><dd>{selectedMachine.serverMachineId || t('Pending attach')}</dd></div>
                </dl></section>
                <section className="detail-section"><h3>{t('Reported runtimes')}</h3><div className="runtime-chips">
                  {selectedMachine.runtimes?.map((runtime) => <span key={runtime}>{runtimeLabel(runtime)}</span>)}
                  {!selectedMachine.runtimes?.length && <p>{t('No runtimes reported. Attach and start the official daemon first.')}</p>}
                </div></section>
                <section className="detail-section"><h3>{t('Agents on this machine')} <span>{selectedMachine.agents.length}</span></h3><div className="machine-agent-list">
                  {selectedMachine.agents.map((agent) => <button type="button" key={agent.id} onClick={() => setSelection({ type: 'agent', id: agent.id })}>
                    <span className="machine-agent-name"><Avatar as="span" className="avatar small" src={agentAvatarSrc(agent)} name={agentDisplayName(agent)} />{agentDisplayName(agent)}</span><small>{runtimeLabel(agent.runtime)} · {t(presenceFor(agent).label)}</small>
                  </button>)}
                  {!selectedMachine.agents.length && <p>{t('Add an agent after this machine reports at least one runtime.')}</p>}
                </div></section>
                {selectedMachine.status === 'waiting_attach' && (selectedMachine.installCommand || selectedMachine.attachCommand) && <section className="detail-section"><h3>{selectedMachine.installCommand ? t('One-command install and bind') : t('Official attach command')}</h3>
                  <code className="inline-command">{selectedMachine.installCommand || selectedMachine.attachCommand}</code></section>}
              </div>
            </>
          ) : <div className="empty-state"><strong>{t('Select a resource')}</strong><span>{t('Add a machine to begin.')}</span></div>}
        </section>
      </div>}
      {dialog === 'agent' && <AddAgentDialog computers={creationMachines} initialComputerId={compact ? undefined : selectedMachine?.id}
        onClose={() => setDialog(null)} onCreated={agentCreated} />}
      {dialog === 'edit-agent' && selectedAgent && <AddAgentDialog
        computers={allMachines.filter((machine) => machine.id === selectedAgent.computerId || !isHostedMachine(machine))} agent={selectedAgent}
        onClose={() => setDialog(null)} onCreated={agentCreated} />}
    </main>
  )
}
