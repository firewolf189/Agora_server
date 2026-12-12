import { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { agentAvatarSrc, DEFAULT_AGENT_AVATAR_URL, machineAvatarSrc, runtimeAvatarSrc } from '../avatars.js'
import { machineDisplayName, machineLabel } from '../machines.js'
import { validUnicodeName } from '../nameRules.js'
import { agentDisplayName } from '../presence.js'
import { runtimeLabel } from '../runtimes.js'
import { useI18n } from '../i18n.jsx'
import Avatar from './Avatar.jsx'
import AvatarPicker from './AvatarPicker.jsx'
import IconSelect from './IconSelect.jsx'

export default function AddAgentDialog({ computers, initialComputerId, agent = null, onClose, onCreated }) {
  const { t } = useI18n()
  const editing = Boolean(agent)
  const cloudComputer = computers.find((computer) => computer.isCloud && computer.online)
  const firstComputer = computers.find((computer) => computer.id === (agent?.computerId || initialComputerId)) || (!editing && cloudComputer) || computers[0] || null
  const initialRuntime = agent?.runtime || firstComputer?.runtimes?.[0] || ''
  const [draft, setDraft] = useState({
    name: agent?.name || '',
    displayName: agent ? agentDisplayName(agent) : '',
    description: agent?.description || '',
    avatarUrl: agent?.avatarUrl || DEFAULT_AGENT_AVATAR_URL,
    computerId: firstComputer?.id || '',
    runtime: initialRuntime,
    model: agent?.model || '',
    startImmediately: true,
    credBaseUrl: agent?.cloudCredential?.baseUrl || '',
    credEnv: agent?.cloudCredential?.env || 'daily',
    credSandbox: Boolean(agent?.cloudCredential?.useSandbox),
    credSecret: '',
    credUserId: agent?.cloudCredential?.userId || '',
  })
  const [pendingAction, setPendingAction] = useState('')
  const [created, setCreated] = useState(null)
  const [cloudProgress, setCloudProgress] = useState(null)
  const [error, setError] = useState('')
  const [displayNameError, setDisplayNameError] = useState('')
  const [probe, setProbe] = useState({ status: 'idle', message: '' })
  const [initialCredential] = useState(() => ({
    baseUrl: agent?.cloudCredential?.baseUrl || '',
    env: agent?.cloudCredential?.env || 'daily',
    sandbox: Boolean(agent?.cloudCredential?.useSandbox),
    userId: agent?.cloudCredential?.userId || '',
  }))
  const [detectionAttempt, setDetectionAttempt] = useState(0)
  const [detection, setDetection] = useState({
    status: firstComputer && initialRuntime ? 'loading' : 'unavailable',
    models: [],
    default: null,
    error: '',
  })
  const detectionRequest = useRef(0)
  const selectedComputer = computers.find((computer) => computer.id === draft.computerId) || null
  const runtimes = selectedComputer?.runtimes || []
  const runtimeAvailable = Boolean(selectedComputer && draft.runtime && runtimes.includes(draft.runtime))
  // IconSelect 选项集合：label 走 machineDisplayName/runtimeLabel 以保持中英切换，
  // logo 走 machineAvatarSrc/runtimeAvatarSrc（Devix/FAM 用平台 logo，本地机器回落默认 logo2，
  // 运行时按 CLI 品牌匹配对应 svg），status 只在机器下拉里有值（Online/Offline/…）。
  const machineOptions = computers
    .map((computer) => ({ id: computer.id, label: machineDisplayName(computer, t),
      logo: machineAvatarSrc(computer), status: machineLabel(computer, t) }))
  const runtimeOptions = runtimes
    .map((runtime) => ({ id: runtime, label: runtimeLabel(runtime), logo: runtimeAvatarSrc(runtime) }))
  const initialModelKey = useRef(editing ? `${draft.computerId}:${draft.runtime}` : null)
  const pending = Boolean(pendingAction)
  const cloudRuntime = draft.runtime === 'fam' || draft.runtime === 'cloudagent'
  const credentialDirty = Boolean(editing && cloudRuntime && (
    draft.credSecret.trim() !== ''
    || (draft.runtime === 'fam' ? draft.credEnv !== initialCredential.env : draft.credBaseUrl !== initialCredential.baseUrl)
    || (draft.runtime === 'fam' && draft.credSandbox !== initialCredential.sandbox)
    || draft.credUserId !== initialCredential.userId
  ))
  const configurationDirty = editing && (
    draft.description !== (agent.description || '')
    || draft.computerId !== agent.computerId
    || draft.runtime !== agent.runtime
    || draft.model !== agent.model
    || credentialDirty
  )
  const restartRequired = Boolean(editing && agent.started && configurationDirty)
  const machineChanged = Boolean(editing && draft.computerId !== agent.computerId)

  function update(field, value) {
    setDraft((current) => ({ ...current, [field]: value }))
    setError('')
    if (field === 'displayName') setDisplayNameError('')
  }

  function selectComputer(computerId) {
    const computer = computers.find((item) => item.id === computerId)
    const runtime = computer?.runtimes?.[0] || ''
    setDraft((current) => ({ ...current, computerId, runtime, model: '' }))
    setDetection({ status: runtime ? 'loading' : 'unavailable', models: [], default: null, error: '' })
    setProbe({ status: 'idle', message: '' })
    setError('')
  }

  function selectRuntime(runtime) {
    setDraft((current) => ({ ...current, runtime, model: '' }))
    setDetection({ status: runtime ? 'loading' : 'unavailable', models: [], default: null, error: '' })
    setProbe({ status: 'idle', message: '' })
    setError('')
  }

  // 草稿凭证探测（设计 D4）：填完即验证；编辑态 secret 留空时服务端
  // 用已存凭证。401/403/超时当场报错。
  async function probeCredential() {
    if (probe.status === 'loading') return
    setProbe({ status: 'loading', message: '' })
    try {
      const result = await api('/api/cloud-credential/probe', {
        method: 'POST',
        body: JSON.stringify({
          runtime: draft.runtime,
          ...(draft.runtime === 'fam' ? { env: draft.credEnv } : { baseUrl: draft.credBaseUrl.trim() }),
          secret: draft.credSecret.trim(),
          userId: draft.credUserId.trim(),
          agentCode: draft.model.trim(),
          ...(editing ? { agentId: agent.id } : {}),
        }),
      })
      if (result.ok) {
        const detail = draft.runtime === 'fam'
          ? `credential_id=${result.credentialId ?? '?'} · ${result.env ?? ''} · ${result.agentName ?? ''}`
          : t('Sandbox reachable.')
        setProbe({ status: 'ok', message: `${t('Credential verified.')} ${detail}`.trim() })
      } else {
        setProbe({ status: 'error', message: result.message || result.code || t('Credential verification failed.') })
      }
    } catch (reason) {
      setProbe({ status: 'error', message: reason.message })
    }
  }

  function retryDetection() {
    setDetection({ status: runtimeAvailable ? 'loading' : 'unavailable', models: [], default: null, error: '' })
    setDetectionAttempt((value) => value + 1)
  }

  useEffect(() => {
    if (!runtimeAvailable) return undefined
    const requestId = ++detectionRequest.current
    const key = `${draft.computerId}:${draft.runtime}`
    const preserveModel = initialModelKey.current === key
    initialModelKey.current = null
    let cancelled = false
    api(`/api/computers/${encodeURIComponent(draft.computerId)}/runtimes/${encodeURIComponent(draft.runtime)}/models`)
      .then((result) => {
        if (cancelled || requestId !== detectionRequest.current) return
        const kind = result.outcome?.kind || 'error'
        const models = Array.isArray(result.models) ? result.models : []
        setDetection({
          status: kind,
          models,
          default: result.default || null,
          error: result.error || '',
        })
        setDraft((current) => {
          if ((preserveModel && current.model) || current.model || kind !== 'live') return current
          return { ...current, model: result.default || models[0]?.id || '' }
        })
      })
      .catch((reason) => {
        if (!cancelled && requestId === detectionRequest.current) {
          setDetection({ status: 'error', models: [], default: null, error: reason.message })
        }
      })
    return () => { cancelled = true }
  }, [draft.computerId, draft.runtime, detectionAttempt, runtimeAvailable])

  // Devix start is an async long operation: poll the live agent view so the
  // result panel shows the real lifecycle (creating -> running / start_failed).
  useEffect(() => {
    if (!created || created.agent?.runtime !== 'cloudagent' || created.agent?.started) return undefined
    let cancelled = false
    const timer = setInterval(async () => {
      try {
        const result = await api('/api/agents')
        if (cancelled) return
        const fresh = result.agents?.find((item) => item.id === created.agent.id)
        if (!fresh) return
        setCloudProgress(fresh)
        if (fresh.started || ['start_failed', 'stopped', 'machine_offline'].includes(fresh.lifecycleState)) clearInterval(timer)
      } catch { /* keep polling */ }
    }, 2000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [created])

  async function submit(event, restart = restartRequired) {
    event?.preventDefault()
    if (pending) return
    const name = draft.name.trim()
    if (!editing && (!validUnicodeName(name) || name.toLowerCase() === 'all')) {
      setError(t('Use letters or numbers in any language, underscores, or hyphens without spaces. The name “all” is reserved.'))
      return
    }
    if ((!editing || configurationDirty) && (!selectedComputer || !runtimes.includes(draft.runtime) || !draft.model.trim())) {
      setError(t('Select a reported runtime and enter a model before saving the agent.'))
      return
    }
    if (!editing && !draft.description.trim()) {
      setError(t('Agent description is required.'))
      return
    }
    if (!draft.displayName.trim()) {
      setError(t('Display name is required.'))
      return
    }
    setPendingAction(restart ? 'restart' : 'save')
    setError('')
    setDisplayNameError('')
    // 凭证携带规则：新建时任一字段非空才携带（FAM 地址由环境选择推导，
    // 不算用户输入）；编辑时仅携带变更（secret 留空 = 保持不变，服务端逐字段合并）。
    const credentialPayload = {}
    if (cloudRuntime && (!editing
      ? (draft.credSecret.trim() || draft.credUserId.trim() || (draft.runtime === 'fam' && draft.credSandbox) || (draft.runtime !== 'fam' && draft.credBaseUrl.trim()))
      : credentialDirty)) {
      credentialPayload.cloudCredential = {
        ...(draft.runtime === 'fam' ? { env: draft.credEnv, useSandbox: draft.credSandbox } : { baseUrl: draft.credBaseUrl.trim() }),
        secret: draft.credSecret.trim(),
        userId: draft.credUserId.trim(),
      }
    }
    try {
      const result = await api(editing ? `/api/agents/${encodeURIComponent(agent.id)}` : '/api/agents', {
        method: editing ? 'PATCH' : 'POST',
        body: JSON.stringify({
          displayName: draft.displayName.trim(),
          description: draft.description,
          avatarUrl: draft.avatarUrl,
          computerId: draft.computerId,
          runtime: draft.runtime,
          model: draft.model.trim(),
          ...credentialPayload,
          ...editing ? { restart } : { name, startImmediately: draft.startImmediately },
        }),
      })
      if (!editing) setCreated(result)
      if (editing && result.ok === false) {
        setError(result.configSaved
          ? t('Configuration was saved, but the Agent restart failed. The new configuration was kept.')
          : t('The Agent could not be stopped safely. The previous machine and configuration were kept.'))
      }
      try {
        await onCreated?.(result)
      } catch {
        setError(t('The agent was saved, but the resource list could not be refreshed. Close this dialog and refresh the view.'))
      }
    } catch (reason) {
      if (reason.code === 'duplicate_display_name') {
        setDisplayNameError(t('This display name is already in use or conflicts with an Agent name.'))
      } else {
        setError(reason.message)
      }
    } finally {
      setPendingAction('')
    }
  }

  const startSent = created?.startResult?.sent === 1 || created?.startResult?.sent === true
  const resultAgent = cloudProgress || created?.agent
  const cloudStarting = resultAgent?.runtime === 'cloudagent' && !resultAgent?.started && resultAgent?.lifecycleState === 'starting'
  const cloudFailed = resultAgent?.runtime === 'cloudagent' && resultAgent?.lifecycleState === 'start_failed'
  const selectedModel = detection.models.find((model) => model.id === draft.model)
  const missingConfig = detection.status === 'missing_config' || detection.error === 'missing_config'
  const qoderLoginHint = draft.runtime === 'qoder'
    && !draft.model.trim()
    && detection.models.length === 0
    && (detection.status === 'no_models'
      || detection.status === 'unsupported'
      || (detection.status === 'error' && !['machine_offline', 'machine_disconnected'].includes(detection.error)))
  // qoder 的模型列表来自 CLI 探测，值就是合法模型 id；用下拉框避免
  // datalist 按已填的默认值（Auto）过滤、必须先删字才能选其他模型。
  const qoderModelSelect = draft.runtime === 'qoder' && detection.models.length > 0
  const modelOptions = qoderModelSelect && draft.model && !detection.models.some((model) => model.id === draft.model)
    ? [{ id: draft.model, label: draft.model }, ...detection.models]
    : detection.models
  const detectionMessage = detection.status === 'loading'
    ? t('Detecting models on this machine…')
    : detection.status === 'live'
      ? detection.models.length && detection.models.every((model) => model.verified === 'suggestion_only')
        ? t('Static suggestions only; verify the model with this runtime.')
        : t('Live model detection completed. Runtime configuration is ready.')
      : missingConfig
        ? t('The runtime driver was detected, but its configuration is incomplete. Complete runtime login or configuration before starting.')
        : detection.status === 'no_models'
          ? t('The runtime driver was detected, but no models were returned. Enter a model manually.')
          : detection.status === 'unsupported'
            ? t('The runtime driver was detected, but model detection is unsupported. Enter a model manually.')
            : detection.status === 'error'
              ? detection.error === 'machine_offline' || detection.error === 'machine_disconnected'
                ? t('The machine is offline. Enter a model manually or reconnect and retry.')
                : detection.error === 'model_detection_timeout'
                  ? t('Model detection timed out. Enter a model manually or retry.')
                  : t('Model detection failed. Enter a model manually or retry.')
              : ''
  const title = editing ? t('Edit agent') : t('Add agent')

  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="add-agent-title">
        <header className="dialog-header">
          <div><h2 id="add-agent-title">{title}</h2><p>{t(editing
            ? 'Display-name changes are saved without a restart. Runtime changes offer an explicit save-and-restart action.'
            : 'Create a persistent agent on a machine that has reported its runtimes.')}</p></div>
          <button type="button" className="close-panel" onClick={onClose} disabled={pending} aria-label={t('Close agent dialog')}>×</button>
        </header>
        {!created ? (
          <form className="resource-form agent-form" onSubmit={(event) => submit(event, restartRequired)}>
            <div className="form-grid">
              {!editing && <div><label htmlFor="agent-name">{t('Internal name')}</label><input id="agent-name" data-tour="agent-name" value={draft.name}
                onChange={(event) => update('name', event.target.value)} placeholder="reviewer" maxLength={64} autoFocus required /></div>}
              <div><label htmlFor="agent-display-name">{t('Display name')}</label><input id="agent-display-name" data-tour="agent-display" value={draft.displayName}
                onChange={(event) => update('displayName', event.target.value)} placeholder={t('Review Agent')} maxLength={128} autoFocus={editing} required
                aria-invalid={displayNameError ? 'true' : undefined} aria-describedby={displayNameError ? 'agent-display-name-error' : undefined} />
                {displayNameError && <div id="agent-display-name-error" className="form-error" role="alert">{displayNameError}</div>}</div>
              <IconSelect id="agent-computer" tour="agent-machine" label={t('Machine')}
                value={draft.computerId} options={machineOptions}
                placeholder={t('No machines')} onChange={selectComputer} disabled={!computers.length} />
              <IconSelect id="agent-runtime" tour="agent-runtime" label={t('Runtime')}
                value={draft.runtime} options={runtimeOptions}
                placeholder={t('No runtimes reported')} onChange={selectRuntime} disabled={!runtimes.length} />
            </div>
            <label htmlFor="agent-description">{t('Description')} {!editing && <span>({t('required')})</span>}</label>
            <textarea id="agent-description" data-tour="agent-description" value={draft.description} rows={6} maxLength={4000} required={!editing}
              onChange={(event) => update('description', event.target.value)}
              placeholder={t('Define this agent’s role, tasks, responsibility boundaries, and output requirements.')} />
            <label>{t('Avatar')}</label>
            <AvatarPicker value={draft.avatarUrl} onChange={(url) => update('avatarUrl', url)} />
            <p className="field-help">{t('Choose a preset avatar or upload your own.')}</p>
            <label htmlFor="agent-model">{draft.runtime === 'fam' ? t('FAM Agent Code') : t('Model')}</label>
            {qoderModelSelect ? (
              <select id="agent-model" data-tour="agent-model" value={draft.model} required
                onChange={(event) => update('model', event.target.value)}>
                {modelOptions.map((model) => <option key={model.id} value={model.id}>{model.label || model.id}</option>)}
              </select>
            ) : (
              <input id="agent-model" data-tour="agent-model" value={draft.model} onChange={(event) => update('model', event.target.value)}
                placeholder={draft.runtime === 'fam' ? 'cc_test' : draft.runtime === 'qoder' ? 'Auto' : 'provider/model'} maxLength={128} list="agent-model-options" autoComplete="off" required />
            )}
            <datalist id="agent-model-options">
              {detection.models.map((model) => <option key={model.id} value={model.id}
                label={`${model.label || model.id}${model.verified === 'suggestion_only' ? ` · ${t('suggestion only')}` : ''}`} />)}
            </datalist>
            <div className={`model-detection ${missingConfig ? 'missing_config' : detection.status}`}>
              <span>{detectionMessage}</span>
              {['error', 'unsupported', 'no_models', 'missing_config'].includes(detection.status) && <button type="button" onClick={retryDetection}>{t('Retry detection')}</button>}
            </div>
            {qoderLoginHint && <p className="form-hint model-warning model-warning-strong">{t('No Qoder models were detected. If the Qoder CLI on this machine is not signed in, run `qoder login` there. It prints a one-time https://qoder.com/device/... sign-in page; open it in a browser to finish signing in (check with `qoder status`), then retry detection. You can also enter a model such as Auto manually.')}</p>}
            <p className="field-help">{draft.runtime === 'fam'
              ? t('Enter the agent_code (agent_id) of the target FAM agent.')
              : t('Runtime driver detection and launch readiness are separate. Search detected models or enter a custom provider/model.')}</p>
            {cloudRuntime && (
              <fieldset className="credential-section">
                <legend>{t('Cloud credential')}</legend>
                <div className="form-grid">
                  {draft.runtime === 'fam' ? (
                    <div><label htmlFor="agent-cred-env">{t('FAM environment')}</label>
                      <select id="agent-cred-env" value={draft.credEnv}
                        onChange={(event) => update('credEnv', event.target.value)}>
                        <option value="daily">{t('Daily')}</option>
                        <option value="prod">{t('Production')}</option>
                      </select></div>
                  ) : (
                    <div><label htmlFor="agent-cred-baseurl">{t('Devix sandbox URL')}</label>
                      <input id="agent-cred-baseurl" value={draft.credBaseUrl}
                        onChange={(event) => update('credBaseUrl', event.target.value)}
                        placeholder="https://…" maxLength={512} autoComplete="off" /></div>
                  )}
                  {draft.runtime === 'fam' && <div><label htmlFor="agent-cred-userid">{t('Employee ID')}</label>
                    <input id="agent-cred-userid" value={draft.credUserId}
                      onChange={(event) => update('credUserId', event.target.value)}
                      placeholder={t('Defaults to the server configuration')} maxLength={64} autoComplete="off" /></div>}
                </div>
                {draft.runtime === 'fam' && (
                  <label className="checkbox-field credential-sandbox">
                    <input id="agent-cred-sandbox" type="checkbox" checked={draft.credSandbox}
                      onChange={(event) => update('credSandbox', event.target.checked)} />
                    {t('Use sandbox container (can run commands)')}
                  </label>
                )}
                {draft.runtime === 'fam' && <p className="field-help credential-sandbox-help">{t('Sandbox mode runs the agent in an isolated container that can execute commands; it is reclaimed between turns and cannot reach this server, so attachments stay text-only. Off = pure conversation advisor.')}</p>}
                <label htmlFor="agent-cred-secret">{draft.runtime === 'fam' ? t('FAM JWT') : t('Devix token')}</label>
                <input id="agent-cred-secret" type="password" value={draft.credSecret}
                  onChange={(event) => update('credSecret', event.target.value)}
                  placeholder={editing && agent?.cloudCredential?.configured ? t('Configured; leave blank to keep unchanged') : ''}
                  maxLength={4096} autoComplete="new-password" />
                <div className="credential-probe">
                  <button type="button" className="secondary-action" onClick={probeCredential} disabled={probe.status === 'loading'}>
                    {probe.status === 'loading' ? t('Verifying…') : t('Verify credential')}
                  </button>
                  {probe.status === 'ok' && <span className="form-hint">{probe.message}</span>}
                  {probe.status === 'error' && <span className="form-error" role="alert">{probe.message}</span>}
                </div>
                <p className="field-help">{t('Credentials are stored per agent and never shown again after saving. Leave fields blank to fall back to the server configuration.')}</p>
              </fieldset>
            )}
            {selectedModel?.verified === 'suggestion_only' && <p className="form-hint model-warning">{t('This is a static suggestion, not a verified launchable model.')}</p>}
            {machineChanged && agent.started && <p className="form-hint model-warning">{t('Changing machines first stops the Agent on its current machine, then migrates the saved configuration. This is not a normal in-place restart.')}</p>}
            {!editing && <label className="checkbox-field"><input type="checkbox" checked={draft.startImmediately}
              onChange={(event) => update('startImmediately', event.target.checked)} /> {t('Start immediately after creation')}</label>}
            {!runtimes.length && <p className="form-hint">{t('Attach this machine and wait for daemon ready before creating its first agent.')}</p>}
            {error && <div className="form-error" role="alert">{error}</div>}
            <div className="dialog-actions">
              <button type="button" className="secondary-action" onClick={onClose} disabled={pending}>{t('Cancel')}</button>
              {restartRequired && <button type="button" className="secondary-action" onClick={(event) => submit(event, false)} disabled={pending}>
                {pendingAction === 'save' ? t('Saving…') : t('Save only')}
              </button>}
              <button type="submit" className="primary-action" data-tour="agent-create" disabled={pending || !selectedComputer || !runtimes.length}>
                {pendingAction === 'restart' ? t('Restarting…') : pendingAction === 'save' ? t('Saving…')
                  : editing && restartRequired ? t('Save and restart agent') : editing ? t('Save changes') : t('Create agent')}
              </button>
            </div>
          </form>
        ) : (
          <div className="creation-result">
            <span className={`status-dot ${resultAgent.started ? 'active' : resultAgent.lifecycleState === 'starting' ? 'connecting' : 'offline'}`}></span>
            <h3><Avatar as="span" className="avatar small" src={agentAvatarSrc(resultAgent)} name={agentDisplayName(resultAgent)} />{agentDisplayName(resultAgent)} {t('was created')}</h3>
            <p>{resultAgent.started
              ? t('The daemon acknowledged the start and the Agent is running.')
              : cloudStarting
                ? t('Creating the Devix cloud session… The agent is running once the cloud session acknowledges startup.')
                : cloudFailed
                  ? t('The Devix cloud session failed to start. Resolve the cause below, then use Start on this agent.')
                  : startSent
                    ? t('The start command was sent. The Agent is starting and is not considered running until the daemon acknowledges it.')
                    : created.startResult
                      ? t('The agent was saved, but startup failed or the machine was unavailable. Use Start on this existing agent after resolving the cause. Do not create it again.')
                      : t('The agent was saved without starting. Use Start when its machine is ready.')}</p>
            <dl className="agent-facts">
              <div><dt>{t('Machine')}</dt><dd>{resultAgent.computerName}</dd></div>
              <div><dt>{t('Runtime')}</dt><dd>{runtimeLabel(resultAgent.runtime)}</dd></div>
              <div><dt>{t('Model')}</dt><dd>{resultAgent.model}</dd></div>
              <div><dt>{t('Status')}</dt><dd>{resultAgent.lifecycleState || resultAgent.status}</dd></div>
            </dl>
            {resultAgent.lifecycleError && <div className="form-error" role="alert">{resultAgent.lifecycleError}</div>}
            {error && <div className="form-error" role="alert">{error}</div>}
            <div className="dialog-actions"><button type="button" className="primary-action" onClick={onClose}>{t('Done')}</button></div>
          </div>
        )}
      </section>
    </div>
  )
}
