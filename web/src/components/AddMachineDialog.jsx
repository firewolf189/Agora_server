import { useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'
import { validUnicodeName } from '../nameRules.js'
import { copyText } from '../clipboard.js'

const stages = [
  { id: 'attach', label: 'Attach the official CLI', waiting: 'Waiting for attach' },
  { id: 'daemon', label: 'Start the daemon', waiting: 'Waiting for daemon ready' },
  { id: 'online', label: 'Machine ready', waiting: 'Online' },
]

export default function AddMachineDialog({ computers, onClose, onCreated }) {
  const { t } = useI18n()
  const [name, setName] = useState('')
  const [pending, setPending] = useState(false)
  const [created, setCreated] = useState(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const machine = created
    ? computers.find((computer) => computer.id === created.computer.id) || created.computer
    : null
  const stageIndex = !machine || machine.status === 'waiting_attach' ? 0 : machine.online && machine.ready ? 2 : 1

  async function submit(event) {
    event.preventDefault()
    const trimmed = name.trim()
    if (!validUnicodeName(trimmed)) {
      setError(t('Use letters or numbers in any language, underscores, or hyphens without spaces.'))
      return
    }
    setPending(true)
    setError('')
    try {
      const result = await api('/api/computers', {
        method: 'POST',
        body: JSON.stringify({ name: trimmed }),
      })
      setCreated(result)
      try {
        await onCreated?.(result)
      } catch {
        setError(t('The machine was created, but the list could not be refreshed. Close this dialog and refresh the view.'))
      }
    } catch (reason) {
      setError(reason.message)
    } finally {
      setPending(false)
    }
  }

  async function copyCommand(id, command) {
    setError('')
    // 统一复制工具：安全上下文走 Clipboard API，HTTP 内网环境自动降级 execCommand。
    if (await copyText(command)) {
      setCopied(id)
      return
    }
    setError(`${t('Clipboard access is unavailable')}. ${t('Select and copy the command manually.')}`)
  }

  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="add-machine-title">
        <header className="dialog-header">
          <div><h2 id="add-machine-title">{t('Add machine')}</h2><p>{t('Connect an official Agora daemon without changing its source code.')}</p></div>
          <button type="button" className="close-panel" onClick={onClose} disabled={pending} aria-label={t('Close add machine dialog')}>×</button>
        </header>
        {!created ? (
          <form className="resource-form" onSubmit={submit}>
            <label htmlFor="machine-name">{t('Machine name')}</label>
            <input id="machine-name" data-tour="machine-name" value={name} onChange={(event) => { setName(event.target.value); setError('') }}
              placeholder="构建机器2号" maxLength={64} autoFocus required />
            <p className="field-help">{t('A pending record is created first. Its credential is issued later by the official attach command.')}</p>
            {error && <div className="form-error" role="alert">{error}</div>}
            <div className="dialog-actions">
              <button type="button" className="secondary-action" onClick={onClose} disabled={pending}>{t('Cancel')}</button>
              <button type="submit" className="primary-action" data-tour="machine-create" disabled={pending}>{pending ? t('Creating…') : t('Create machine')}</button>
            </div>
          </form>
        ) : (
          <div className="machine-onboarding">
            <ol className="attach-progress" aria-label={t('Machine connection progress')}>
              {stages.map((stage, index) => (
                <li key={stage.id} className={index < stageIndex ? 'complete' : index === stageIndex ? 'current' : ''}>
                  <span>{index + 1}</span><div><strong>{t(stage.label)}</strong><small>{index < stageIndex ? t('Complete') : index === stageIndex ? t(stage.waiting) : t('Pending')}</small></div>
                </li>
              ))}
            </ol>
            <div className="command-block" data-tour="machine-run">
              <div><strong>{t('One-command install and bind')}</strong><code>{created.attach.installCommand || created.attach.command}</code></div>
              <button type="button" className="secondary-action" data-tour="machine-copy" onClick={() => copyCommand('install', created.attach.installCommand || created.attach.command)}>
                {copied === 'install' ? t('Copied') : t('Copy command')}
              </button>
              {created.attach.installScriptUrl && <a className="text-button" href={created.attach.installScriptUrl} download>{t('Download script')}</a>}
              <details className="manual-attach">
                <summary>{t('Manual steps (fallback)')}</summary>
                <div><strong>1. {t('Sign in to this server')}</strong><code>{created.attach.loginCommand}</code></div>
                <div><strong>2. {t('Attach as')} {machine.name}</strong><code>{created.attach.command}</code></div>
                <button type="button" className="secondary-action" onClick={() => copyCommand('attach', created.attach.command)}>
                  {copied === 'attach' ? t('Copied') : t('Copy attach command')}
                </button>
                <div><strong>3. {t('Start or restart the daemon')}</strong><code>{created.attach.startCommand}</code></div>
              </details>
            </div>
            <p className="onboarding-note">{t('Keep this dialog open while attaching. The progress updates when the daemon sends its ready frame.')}</p>
            {error && <div className="form-error" role="alert">{error}</div>}
            <div className="dialog-actions"><button type="button" className="primary-action" onClick={onClose}>{t('Done')}</button></div>
          </div>
        )}
      </section>
    </div>
  )
}
