import { useCallback, useEffect, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'

// Approves `agora-computer login` device grants. Pending requests are polled
// while the dialog is open; a code can also be typed in manually. Approving
// binds the CLI session (and any machine it attaches) to the approving user.
// initialCode：来自 /device?code= 链接，预填输入框并高亮匹配的待授权请求。
export default function DeviceApprovalsDialog({ onClose, initialCode = '' }) {
  const { t } = useI18n()
  const [requests, setRequests] = useState([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [code, setCode] = useState(initialCode)
  const [busy, setBusy] = useState('')
  const normalized = code.trim().toUpperCase()
  const linkCode = initialCode.trim().toUpperCase()
  const linkMatched = requests.some((request) => request.userCode === linkCode)

  const load = useCallback(async () => {
    try {
      const data = await api('/api/auth/device/requests')
      setRequests(data.requests || [])
      setError('')
    } catch (reason) {
      setError(reason.message)
    } finally {
      setLoaded(true)
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, 5_000)
    return () => clearInterval(timer)
  }, [load])

  async function approve(userCode, manual = false) {
    const trimmed = String(userCode || '').trim()
    if (!trimmed) return
    setBusy(trimmed)
    setError('')
    setNotice('')
    try {
      await api('/api/auth/device/approve', {
        method: 'POST',
        body: JSON.stringify(manual ? { userCode: trimmed, manual: true } : { userCode: trimmed }),
      })
      setNotice(t('Approved {code}.', { code: trimmed.toUpperCase() }))
      setCode('')
      await load()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="device-approvals-title">
        <header className="dialog-header">
          <div><h2 id="device-approvals-title">{t('Device approvals')}</h2><p>{t('Approve a CLI login by its user code. The device becomes yours.')}</p></div>
          <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close device approvals')}>×</button>
        </header>
        <div className="resource-form">
          {!loaded ? (
            <div className="empty-state" role="status">{t('Loading…')}</div>
          ) : requests.length === 0 ? (
            <div className="empty-state"><strong>{t('No pending device requests.')}</strong><span>{t('Run `agora-computer login` on a machine to create one.')}</span></div>
          ) : (
            <ul className="device-request-list">
              {requests.map((request) => (
                <li key={request.userCode} className={`device-request-row${normalized && request.userCode === normalized ? ' device-request-match' : ''}`}>
                  <div><code>{request.userCode}</code><small>{t('Expires in {count} s', { count: request.expiresIn })}</small></div>
                  <button type="button" className="primary-action" disabled={Boolean(busy)}
                    onClick={() => approve(request.userCode)}>
                    {busy === request.userCode ? t('Saving…') : t('Approve')}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {linkCode && loaded && !linkMatched && (
            <p className="form-notice" role="status">{t('No pending request matches {code}. It may have expired or already been approved.', { code: linkCode })}</p>
          )}
          <form className="device-code-form" onSubmit={(event) => { event.preventDefault(); void approve(code, true) }}>
            <label htmlFor="device-user-code">{t('Enter user code')}</label>
            <div className="device-code-row">
              <input id="device-user-code" value={code} placeholder="XXXX-XXXX" maxLength={16}
                onChange={(event) => { setCode(event.target.value); setError(''); setNotice('') }} />
              <button type="submit" className="secondary-action" disabled={Boolean(busy) || !code.trim()}>{t('Approve')}</button>
              <button type="button" className="secondary-action" onClick={() => { setNotice(''); void load() }}>{t('Refresh')}</button>
            </div>
          </form>
          {notice && <p className="form-notice" role="status">{notice}</p>}
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="dialog-actions"><button type="button" className="primary-action" onClick={onClose}>{t('Done')}</button></div>
        </div>
      </section>
    </div>
  )
}