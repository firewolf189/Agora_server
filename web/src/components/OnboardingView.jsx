import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { copyText as copyToClipboard } from '../clipboard.js'
import DeviceApprovalsDialog from './DeviceApprovalsDialog.jsx'
import { useI18n } from '../i18n.jsx'

const STEP_TITLES = {
  computer_created: 'Create a machine',
  computer_bound: 'Install and bind',
  sample_created: 'Sample channel and agents',
  first_topic: 'Start your first topic',
}

function Step({ index, title, done, active, children }) {
  const { t } = useI18n()
  return (
    <section className={`onboarding-step${done ? ' done' : ''}${active ? ' active' : ''}`}>
      <header className="onboarding-step-head">
        <span className="onboarding-step-index" aria-hidden="true">{done ? '✓' : index}</span>
        <div>
          <strong>{t(title)}</strong>
          <small>{done ? t('Done') : active ? t('In progress') : ''}</small>
        </div>
      </header>
      {children}
    </section>
  )
}

// 5 步引导：状态全部由服务端派生（GET /api/onboarding/state），页面打开/轮询时
// 自动刷新；注册后自动进入，UserMenu 常驻恢复入口，随时可跳过。
export default function OnboardingView({ computers, onChanged, onOpenChannel, onSkip }) {
  const { t } = useI18n()
  const [state, setState] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [install, setInstall] = useState(null)
  const [createdChannel, setCreatedChannel] = useState(null)
  const [computerId, setComputerId] = useState('')
  const [runtime, setRuntime] = useState('')
  const [model, setModel] = useState('')
  const [showDevices, setShowDevices] = useState(false)
  const [copied, setCopied] = useState(false)
  const [waitingTooLong, setWaitingTooLong] = useState(false)
  const startedAt = useRef(0)

  const refresh = useCallback(async () => {
    try {
      const data = await api('/api/onboarding/state')
      setState(data)
      setWaitingTooLong(!data?.steps?.computer_bound?.done && Date.now() - startedAt.current > 300_000)
      setLoadError('')
    } catch (reason) {
      setLoadError(reason.message)
    }
  }, [])

  useEffect(() => {
    startedAt.current = Date.now()
    void refresh()
    const timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh()
    }, 3_000)
    return () => clearInterval(timer)
  }, [refresh])

  const steps = state?.steps || {}
  const done = (key) => Boolean(steps[key]?.done)
  const readyComputers = computers.filter((computer) => computer.ready && !computer.serverManaged)
  const selectedComputer = readyComputers.find((computer) => computer.id === computerId)
    || readyComputers[0]
    || null
  const runtimes = selectedComputer?.runtimes || []
  const selectedRuntime = runtimes.includes(runtime) ? runtime : runtimes[0] || ''
  const channelId = createdChannel?.id || state?.sampleChannelId || null
  const channelName = createdChannel?.name || state?.sampleChannelName || ''

  async function createComputer() {
    setBusy('computer')
    setError('')
    try {
      const data = await api('/api/onboarding/computer', { method: 'POST', body: JSON.stringify({}) })
      setInstall({ command: data.installCommand, scriptUrl: data.installScriptUrl, computer: data.computer })
      await refresh()
      await onChanged?.()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusy('')
    }
  }

  async function copyCommand() {
    if (!install?.command) return
    if (await copyToClipboard(install.command)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2_000)
    } else {
      setError(t('Clipboard access is unavailable. Select and copy the command manually.'))
    }
  }

  async function createTemplate(templateKey) {
    if (!selectedComputer) return
    setBusy('template')
    setError('')
    try {
      const body = {
        templateKey,
        computerId: selectedComputer.id,
        ...(selectedRuntime ? { runtime: selectedRuntime } : {}),
        ...(model.trim() ? { model: model.trim() } : {}),
      }
      const data = await api('/api/onboarding/template', { method: 'POST', body: JSON.stringify(body) })
      setCreatedChannel(data.channel)
      await refresh()
      await onChanged?.()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="resource-page onboarding-page">
      <header className="resource-page-header">
        <div>
          <p className="eyebrow">AGORA</p>
          <h1>{t('Getting started')}</h1>
          <p>{t('Five steps to your first working agents. Skip anytime.')}</p>
        </div>
        <div className="resource-page-actions">
          <button type="button" className="secondary-action" onClick={onSkip}>{t('Skip for now')}</button>
        </div>
      </header>

      <div className="onboarding-body">
        {state?.activated && (
          <div className="onboarding-success" role="status">
            <strong>{t('You are activated.')}</strong>
            <button type="button" className="primary-action" onClick={() => channelId && onOpenChannel?.(channelId)}>{t('Go to chat')}</button>
          </div>
        )}
        {loadError && <div className="form-error" role="alert">{loadError}</div>}
        {error && <div className="form-error" role="alert">{error}</div>}

        <Step index={1} title={STEP_TITLES.computer_created} done={done('computer_created')} active={!done('computer_created')}>
          {!install ? (
            <div className="onboarding-step-body">
              <p>{t('Create a machine record, then run one command on the machine where your agents will live.')}</p>
              <p className="onboarding-hint">{t('Windows is not supported. macOS Apple Silicon needs Xcode Command Line Tools; Linux needs glibc x86_64.')}</p>
              <button type="button" className="primary-action" disabled={busy === 'computer'} onClick={createComputer}>
                {done('computer_created') ? t('Show install command') : t('Create my machine')}
              </button>
            </div>
          ) : (
            <div className="onboarding-step-body">
              <p>{t('Run this command in a terminal on your machine:')}</p>
              <pre className="onboarding-command"><code>{install.command}</code></pre>
              <div className="onboarding-step-actions">
                <button type="button" className="primary-action" onClick={copyCommand}>{copied ? t('Copied') : t('Copy command')}</button>
                <a className="secondary-action" href={install.scriptUrl} download>{t('Download script')}</a>
              </div>
              <p className="onboarding-hint">{t('Windows is not supported. macOS Apple Silicon needs Xcode Command Line Tools; Linux needs glibc x86_64.')}</p>
            </div>
          )}
        </Step>

        <Step index={2} title={STEP_TITLES.computer_bound} done={done('computer_bound')} active={done('computer_created') && !done('computer_bound')}>
          <div className="onboarding-step-body">
            {done('computer_bound') ? (
              <p>{t('The machine is online and ready.')}</p>
            ) : (
              <>
                <p>{t('After the install finishes, approve the device code in your browser. This page updates automatically.')}</p>
                <div className="onboarding-step-actions">
                  <button type="button" className="secondary-action" onClick={() => setShowDevices(true)}>{t('Device approvals')}</button>
                  <button type="button" className="secondary-action" disabled={busy === 'computer'} onClick={createComputer}>{t('Regenerate command')}</button>
                  <a className="secondary-action" href={`${import.meta.env.BASE_URL}../docs`} target="_blank" rel="noreferrer">{t('Installation FAQ')}</a>
                </div>
                {waitingTooLong && <p className="onboarding-hint">{t('Still waiting? Re-run the install command; it is safe to repeat.')}</p>}
              </>
            )}
          </div>
        </Step>

        <Step index={3} title={STEP_TITLES.sample_created} done={done('sample_created')} active={done('computer_bound') && !done('sample_created')}>
          <div className="onboarding-step-body">
            {done('sample_created') || createdChannel ? (
              <p>{t('Sample channel created: {name}', { name: channelName || t('Sample channel') })}</p>
            ) : (
              <>
                <p>{t('One click creates a channel with role agents and a seeded topic.')}</p>
                {!selectedComputer && <p className="onboarding-hint">{t('Bind a machine in step 2 first.')}</p>}
                {readyComputers.length > 1 && (
                  <label className="onboarding-field">
                    <span>{t('Machine')}</span>
                    <select value={selectedComputer?.id || ''} onChange={(event) => setComputerId(event.target.value)}>
                      {readyComputers.map((computer) => (
                        <option key={computer.id} value={computer.id}>{computer.displayName || computer.name}</option>
                      ))}
                    </select>
                  </label>
                )}
                {runtimes.length > 1 && (
                  <label className="onboarding-field">
                    <span>{t('Runtime')}</span>
                    <select value={selectedRuntime} onChange={(event) => setRuntime(event.target.value)}>
                      {runtimes.map((item) => <option key={item} value={item}>{item}</option>)}
                    </select>
                  </label>
                )}
                <label className="onboarding-field">
                  <span>{t('Model (optional)')}</span>
                  <input value={model} placeholder="default" maxLength={128}
                    onChange={(event) => setModel(event.target.value)} />
                </label>
                <div className="onboarding-templates">
                  {(state?.templates || []).map((template) => (
                    <article className="onboarding-template" key={template.key}>
                      <strong>{template.title}</strong>
                      <p>{template.description}</p>
                      <small>{t('{count} role agents', { count: template.agentCount })}</small>
                      <button type="button" className="primary-action" disabled={busy === 'template' || !selectedComputer}
                        onClick={() => createTemplate(template.key)}>
                        {busy === 'template' ? t('Creating…') : t('Create')}
                      </button>
                    </article>
                  ))}
                </div>
              </>
            )}
          </div>
        </Step>

        <Step index={4} title={STEP_TITLES.first_topic} done={done('first_topic')} active={done('sample_created') && !done('first_topic')}>
          <div className="onboarding-step-body">
            <p>{t('Say hello in the sample channel to activate your workspace.')}</p>
            {channelId && (
              <button type="button" className="primary-action" onClick={() => onOpenChannel?.(channelId)}>{t('Open channel')}</button>
            )}
          </div>
        </Step>
      </div>
      {showDevices && <DeviceApprovalsDialog onClose={() => setShowDevices(false)} />}
    </div>
  )
}
