import { useEffect, useState } from 'react'
import AddMachineDialog from './AddMachineDialog.jsx'
import { api } from '../api.js'
import { withToken } from '../authToken.js'
import { machineLabel, upgradeState } from '../machines.js'
import UpgradeProgressSteps from './UpgradeProgressSteps.jsx'
import { runtimeLabel } from '../runtimes.js'
import { useI18n } from '../i18n.jsx'
import { copyText as copyToClipboard } from '../clipboard.js'
import { watchSSE } from '../sse.js'

function MachineDialog({ machine, onClose, onSave, onDelete }) {
  const { t } = useI18n()
  const [name, setName] = useState(machine.name)
  const [displayName, setDisplayName] = useState(machine.displayName || machine.name)
  const [command, setCommand] = useState(machine.installCommand || machine.attachCommand || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')

  async function copyText(id, text) {
    setError('')
    // 统一复制工具：安全上下文走 Clipboard API，HTTP 内网环境自动降级 execCommand。
    if (await copyToClipboard(text)) {
      setCopied(id)
      return
    }
    setError(`${t('Clipboard access is unavailable')}. ${t('Select and copy the command manually.')}`)
  }

  async function save(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await onSave(machine.id, {
        displayName: displayName.trim(),
        ...machine.status === 'waiting_attach' ? { name: name.trim() } : {},
      })
      onClose()
    } catch (cause) {
      setError(cause.message)
      setBusy(false)
    }
  }

  async function remove() {
    const confirmed = window.confirm(t(
      'Delete this server machine record, revoke its credentials, and disconnect its daemon? Remote workspaces and session files are not deleted.',
    ))
    if (!confirmed) return
    setBusy(true)
    setError('')
    try {
      await onDelete(machine.id)
    } catch (cause) {
      setError(cause.message)
      setBusy(false)
    }
  }

  if (machine.isCloud) return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose()
  }}>
    <section className="resource-dialog machine-modal" role="dialog" aria-modal="true" aria-labelledby="machine-dialog-title">
      <header className="dialog-header">
        <div><p className="eyebrow">{t('Machine management')}</p><h2 id="machine-dialog-title">{machine.displayName || machine.name}</h2></div>
        <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close')}>×</button>
      </header>
      <div className="resource-form agent-form">
        <p><span className={`machine-state ${machine.status}`}>{t(machineLabel(machine, t))}</span></p>
        <p className="form-hint">{t('This is the server-managed Devix cloud sandbox. It is provisioned automatically, cannot be edited, rebound, or deleted, and comes back after a server restart.')}</p>
        <dl className="machine-details">
          <div><dt>{t('Machine ID')}</dt><dd className="machine-id-value">{machine.id}</dd></div>
          <div><dt>{t('OS')}</dt><dd>{machine.os || t('Not reported')}</dd></div>
          <div><dt>{t('Runtime drivers detected')}</dt><dd>{machine.runtimes?.map(runtimeLabel).join(', ') || t('None reported')}</dd></div>
          <div><dt>{t('Agents')}</dt><dd>{machine.agentCount || 0}</dd></div>
        </dl>
        <footer className="dialog-actions">
          <button type="button" className="secondary-action" onClick={onClose}>{t('Close')}</button>
        </footer>
      </div>
    </section>
  </div>

  return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget && !busy) onClose()
  }}>
    <section className="resource-dialog machine-modal" role="dialog" aria-modal="true" aria-labelledby="machine-dialog-title">
      <header className="dialog-header">
        <div><p className="eyebrow">{t('Machine management')}</p><h2 id="machine-dialog-title">{machine.displayName || machine.name}</h2></div>
        <button type="button" className="close-panel" onClick={onClose} disabled={busy} aria-label={t('Close')}>×</button>
      </header>
      <form className="resource-form agent-form" onSubmit={save}>
        <p><span className={`machine-state ${machine.status}`}>{t(machineLabel(machine, t))}</span></p>
        <label>{t('Display name')}<input value={displayName} onChange={(event) => setDisplayName(event.target.value)} maxLength={128} required /></label>
        <label>{t('Binding name')}<input value={name} onChange={(event) => setName(event.target.value)} disabled={machine.status !== 'waiting_attach'} required /></label>
        {machine.status !== 'waiting_attach' && <p className="form-hint">{t('The binding name and machine ID stay stable after attachment. Edit the display name instead.')}</p>}
        <dl className="machine-details">
          <div><dt>{t('Machine ID')}</dt><dd className="machine-id-value">{machine.id}</dd></div>
          <div><dt>{t('agora-computer version')}</dt><dd>{machine.daemonVersion || t('Not reported')}
            {upgradeState(machine).available && <span className="upgrade-alert inline" role="status">{t('agora-computer upgrade available: {version}', { version: machine.latestVersion })}</span>}
            {upgradeState(machine).latest && <span className="upgrade-latest">{t('Up to date')}</span>}
          </dd></div>
          <div><dt>{t('Hostname')}</dt><dd>{machine.hostname || t('Not reported')}</dd></div>
          <div><dt>{t('Runtime drivers detected')}</dt><dd>{machine.runtimes?.map(runtimeLabel).join(', ') || t('None reported')}</dd></div>
          <div><dt>{t('Agents')}</dt><dd>{machine.agentCount || 0}</dd></div>
        </dl>
        {(machine.status === 'waiting_attach' || machine.status === 'offline' || machine.status === 'connecting') && <div className="attach-instructions" data-tour="machine-run">
          <h3>{machine.status === 'offline' ? t('Rebind machine') : t('Continue binding')}</h3>
          <p>{machine.installCommand
            ? t('Run this command on the target machine. It downloads, installs, binds, and starts the daemon automatically. The existing machine ID is preserved.')
            : t('Run this command on the target machine, then start the daemon. The existing machine ID is preserved.')}</p>
          <pre><code>{command || machine.installCommand || machine.attachCommand}</code></pre>
          <div className="attach-actions">
            <button type="button" className="secondary-action" data-tour="machine-copy" onClick={() => copyText('install', command || machine.installCommand || machine.attachCommand)}>
              {copied === 'install' ? t('Copied') : t('Copy command')}
            </button>
            {machine.installScriptUrl && <a className="text-button" href={machine.installScriptUrl} download>{t('Download script')}</a>}
            <button type="button" className="secondary-action" onClick={() => setCommand(machine.installCommand || machine.attachCommand || '')}>
              {machine.installCommand ? t('Refresh install command') : t('Refresh attach command')}
            </button>
          </div>
          {machine.installCommand && machine.attachCommand && <details className="manual-attach">
            <summary>{t('Manual steps (fallback)')}</summary>
            <pre><code>{machine.attachCommand}</code></pre>
            <button type="button" className="secondary-action" onClick={() => copyText('attach', machine.attachCommand)}>
              {copied === 'attach' ? t('Copied') : t('Copy attach command')}
            </button>
          </details>}
        </div>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <footer className="dialog-actions split-actions">
          <button type="button" className="remove-action dialog-danger" onClick={remove} disabled={busy || !machine.deletable} title={!machine.deletable ? t('Virtual machines and machines with Agents cannot be deleted.') : ''}>{t('Delete machine record')}</button>
          <div><button type="button" className="secondary-action" onClick={onClose} disabled={busy}>{t('Cancel')}</button><button type="submit" className="primary-action" disabled={busy}>{busy ? t('Saving…') : t('Save changes')}</button></div>
        </footer>
      </form>
    </section>
  </div>
}

export function MachinesView({ machines, onCreate, onUpdate, onDelete, onViewAgents, onServerEvent, autoOpenCreate = false, onCreateConsumed }) {
  const { t } = useI18n()
  // Arriving via the sidebar "+" shortcut mounts this view with the add
  // dialog already open.
  const [adding, setAdding] = useState(autoOpenCreate)
  const [selectedId, setSelectedId] = useState(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  // 每台机器的升级进度/终态（SSE machine.upgrade 推送，machineId 键控）。
  const [upgrades, setUpgrades] = useState({})
  const [busyUpgrade, setBusyUpgrade] = useState('')
  // watchdog 判定 SSE 僵尸后递增以重建连接。
  const [sseKey, setSseKey] = useState(0)
  const selected = machines.find((machine) => machine.id === selectedId) || null

  // Clear the one-shot pending flag so later visits don't re-open the dialog.
  useEffect(() => {
    if (autoOpenCreate) onCreateConsumed?.()
  }, [autoOpenCreate, onCreateConsumed])

  useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 3000)
    return () => clearTimeout(timer)
  }, [notice])

  // 进页回填：服务端 computers API 携带每台机器最近一次升级的生命周期快照
  // （在途进度/终态），跳页回来不再丢失状态、能判断成败。本地已有状态（SSE 实时
  // 推送或乐观置位）优先，服务端只补缺失键。
  useEffect(() => {
    setUpgrades((current) => {
      let changed = false
      const next = { ...current }
      for (const machine of machines) {
        if (machine.upgrade && !next[machine.id]) {
          next[machine.id] = machine.upgrade
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [machines])

  useEffect(() => {
    const source = new EventSource(withToken('/api/events'))
    source.addEventListener('machine.status', (event) => onServerEvent('machine.status', JSON.parse(event.data)))
    source.addEventListener('machine.upgrade', (event) => {
      const payload = JSON.parse(event.data)
      if (payload?.machineId) setUpgrades((current) => ({ ...current, [payload.machineId]: payload }))
    })
    return watchSSE(source, () => setSseKey((key) => key + 1))
  }, [onServerEvent, sseKey])

  // 卡片红色升级徽标即按钮：点击直接下发升级（与 AgentsView 详情卡同一端点）。
  // 离线机器只展示提醒不可点（daemon 收不到 computer:upgrade 帧）。
  async function upgradeMachine(machine) {
    if (busyUpgrade) return
    const version = machine.latestVersion
    if (!window.confirm(t('Upgrade to {version}? The daemon will restart and agents on this machine will pause briefly.', { version }))) return
    setBusyUpgrade(machine.id)
    setError('')
    setNotice('')
    try {
      await api(`/api/computers/${encodeURIComponent(machine.id)}/upgrade`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      // 乐观置为已下发请求（第一步亮起）；后续真实进度由 SSE machine.upgrade 覆盖。
      setUpgrades((current) => ({ ...current, [machine.id]: { phase: 'progress', stage: 'requested', version, startedAt: new Date().toISOString() } }))
      setNotice(t('Upgrade started. Progress will appear here.'))
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusyUpgrade('')
    }
  }

  async function createMachine(result) {
    await onCreate(result)
  }

  async function updateMachine(id, draft) {
    await onUpdate(id, draft)
    setNotice(t('Machine changes saved.'))
  }

  async function deleteMachine(id) {
    await onDelete(id)
    setSelectedId(null)
  }

  return <main className="agents-view machines-view">
    <header className="resource-page-header"><div><p className="eyebrow">MAP</p><h1>{t('Machines')}</h1><p>{t('Bind computers, inspect daemon status, and manage server-side machine records.')}</p></div><button className="primary-action" data-tour="machine-add" onClick={() => setAdding(true)}>{t('Add machine')}</button></header>
    <p className="resource-note">{t('Deleting a machine removes its server record and credentials. It never deletes the remote daemon, workspaces, or session files.')}</p>
    {notice && <p className="form-success" role="status">{notice}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="machine-grid">
      {machines.map((machine) => <article className="machine-card" key={machine.id}>
        <header><div><h2>{machine.displayName || machine.name}</h2><code>{machine.name}</code></div><span className={`machine-state ${machine.status}`}>{t(machineLabel(machine, t))}</span></header>
        {(() => {
          const state = upgrades[machine.id]
          if (state?.phase === 'progress') {
            return <UpgradeProgressSteps state={state} t={t} />
          }
          // 版本是最终事实：服务端干等超时（upgrade_timeout）但客户端后台装完、
          // daemon 重连追平版本时，失败红字功成身退，避免「实际已成功却常驻报错」。
          if (state?.phase === 'done' && !state.ok) {
            if (machine.latestVersion && machine.daemonVersion === machine.latestVersion) return null
            const retryLabel = t('Retry upgrade to {version}', { version: machine.latestVersion })
            // 失败终态必须给重试入口，否则用户被永久卡在红字上无法再升级。
            // 与首升同一门禁：在线可点、离线只提醒；无发布源时不渲染重试。
            return <>
              <UpgradeProgressSteps state={state} t={t} />
              {machine.latestVersion && (machine.ready
                ? <button type="button" className="upgrade-alert upgrade-action" onClick={() => upgradeMachine(machine)} disabled={Boolean(busyUpgrade)}>
                    {busyUpgrade === machine.id ? t('Upgrading…') : retryLabel}
                  </button>
                : <p className="upgrade-alert" role="status" title={t('Upgrade requires the machine to be online.')}>{retryLabel}</p>)}
            </>
          }
          if (state?.phase === 'done' && state.ok) {
            const version = state.newVersion || state.version
            // daemon 重启上报新版本后版本行自带「已是最新」，成功提示功成身退。
            if (version && machine.daemonVersion !== version) return <p className="upgrade-latest" role="status">{t('Upgrade succeeded: {version}', { version })}</p>
            return null
          }
          if (!upgradeState(machine).available) return null
          const label = t('agora-computer upgrade available: {version}', { version: machine.latestVersion })
          if (!machine.ready) return <p className="upgrade-alert" role="status" title={t('Upgrade requires the machine to be online.')}>{label}</p>
          return <button type="button" className="upgrade-alert upgrade-action" onClick={() => upgradeMachine(machine)} disabled={Boolean(busyUpgrade)}>
            {busyUpgrade === machine.id ? t('Upgrading…') : label}
          </button>
        })()}
        <p>{machine.hostname || t('Hostname not reported')}</p>
        <p>{t('agora-computer version')}: {machine.daemonVersion || t('Not reported')}{upgradeState(machine).latest && <span className="upgrade-latest"> · {t('Up to date')}</span>}</p>
        <p>{machine.runtimes?.length ? machine.runtimes.map(runtimeLabel).join(' · ') : t('No Runtime drivers reported')}</p>
        <p>{t('{count} Agents', { count: machine.agentCount || 0 })}</p>
        <footer className="machine-card-actions">
          <button className="secondary-action" onClick={() => setSelectedId(machine.id)}>{machine.isCloud ? t('View details') : machine.status === 'waiting_attach' ? t('Continue binding') : machine.status === 'offline' ? t('Details / Rebind') : t('View details')}</button>
          {(machine.agentCount || 0) > 0 && <button className="text-button" onClick={() => onViewAgents(machine.id)}>{t('View Agents')}</button>}
        </footer>
      </article>)}
    </div>
    {adding && <AddMachineDialog computers={machines} onClose={() => setAdding(false)} onCreated={createMachine} />}
    {selected && <MachineDialog
      key={selected.id}
      machine={selected}
      onClose={() => setSelectedId(null)}
      onSave={updateMachine}
      onDelete={deleteMachine}
    />}
  </main>
}
