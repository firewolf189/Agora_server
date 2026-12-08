import { useCallback, useEffect, useState } from 'react'
import { api } from '../api.js'
import { copyText } from '../clipboard.js'
import { errorText } from '../errorText.js'
import { useI18n } from '../i18n.jsx'

const EXPIRY_OPTIONS = [1, 3, 7, 14, 30]

function formatDate(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

export default function InviteDialog({ channel, onClose }) {
  const { t } = useI18n()
  const [invites, setInvites] = useState([])
  const [loaded, setLoaded] = useState(false)
  const [note, setNote] = useState('')
  const [expiresInDays, setExpiresInDays] = useState(7)
  const [oneTime, setOneTime] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [createdUrl, setCreatedUrl] = useState('')
  const [confirmResetId, setConfirmResetId] = useState('')

  const load = useCallback(async () => {
    try {
      const data = await api(`/api/channels/${encodeURIComponent(channel.id)}/invites`)
      setInvites(data.invites || [])
      setError('')
    } catch (reason) {
      setError(errorText(t, reason))
    } finally {
      setLoaded(true)
    }
  }, [channel.id, t])

  useEffect(() => { void load() }, [load])

  async function create(event) {
    event.preventDefault()
    setBusy('create')
    setError('')
    setNotice('')
    setCreatedUrl('')
    try {
      const data = await api(`/api/channels/${encodeURIComponent(channel.id)}/invites`, {
        method: 'POST',
        body: JSON.stringify({ note: note.trim() || undefined, expiresInDays, oneTime }),
      })
      setCreatedUrl(data.url)
      setNote('')
      setOneTime(false)
      await load()
    } catch (reason) {
      setError(reason.code === 'rate_limited' ? t('Too many invites created this hour. Try again later.') : errorText(t, reason))
    } finally {
      setBusy('')
    }
  }

  async function revoke(invite) {
    setBusy(invite.id)
    setError('')
    setNotice('')
    try {
      await api(`/api/channels/${encodeURIComponent(channel.id)}/invites/${encodeURIComponent(invite.id)}`, { method: 'DELETE' })
      await load()
    } catch (reason) {
      setError(errorText(t, reason))
    } finally {
      setBusy('')
    }
  }

  async function copy(url) {
    if (await copyText(url)) {
      setNotice(t('Invite link copied.'))
    } else {
      setNotice(t('Copy failed. Select the link and copy it manually.'))
    }
  }

  // 旧版邀请只存哈希、链接无法找回：重置换新 token（旧链接立即失效），
  // 成功后直接复制新链接，列表行随即出现「复制链接」。
  async function resetLink(invite) {
    setBusy(invite.id)
    setError('')
    setNotice('')
    setConfirmResetId('')
    try {
      const data = await api(`/api/channels/${encodeURIComponent(channel.id)}/invites/${encodeURIComponent(invite.id)}/reset-token`, { method: 'POST' })
      await load()
      await copy(data.url)
    } catch (reason) {
      setError(errorText(t, reason))
    } finally {
      setBusy('')
    }
  }

  // 已撤销/过期/用完的链接不再展示：列表只保留可复制、可撤销的有效邀请。
  const activeInvites = invites.filter((invite) => invite.state === 'active')

  const stateLabel = (state) => ({
    active: t('Invite active'),
    revoked: t('Revoked'),
    expired: t('Expired'),
    exhausted: t('Used up'),
  }[state] || state)

  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="invite-dialog-title">
        <header className="dialog-header">
          <div>
            <h2 id="invite-dialog-title">{t('Invite people to {channel}', { channel: `#${channel.name}` })}</h2>
            <p>{t('Anyone with the link must sign in or register with this domain to join.')}</p>
          </div>
          <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close invite dialog')}>×</button>
        </header>
        <div className="resource-form">
          <p className="form-notice" role="note">{t('Invitees will see all messages posted before they join.')}</p>
          <form className="invite-create-form" onSubmit={create}>
            <label htmlFor="invite-note">{t('Note (optional)')}</label>
            <input id="invite-note" value={note} maxLength={200} placeholder={t('e.g. onboarding group')}
              onChange={(event) => setNote(event.target.value)} />
            <div className="invite-options-row">
              <label htmlFor="invite-expiry">{t('Valid for')}</label>
              <select id="invite-expiry" value={expiresInDays} onChange={(event) => setExpiresInDays(Number(event.target.value))}>
                {EXPIRY_OPTIONS.map((days) => (
                  <option key={days} value={days}>
                    {t(days === 1 ? '{count} day' : '{count} days', { count: days })}
                  </option>
                ))}
              </select>
              <label className="invite-one-time">
                <input type="checkbox" checked={oneTime} onChange={(event) => setOneTime(event.target.checked)} />
                {t('One-time link')}
              </label>
            </div>
            <button type="submit" className="primary-action" disabled={busy === 'create'}>
              {busy === 'create' ? t('Creating invite…') : t('Create invite link')}
            </button>
          </form>
          {createdUrl && (
            <div className="invite-created" role="status">
              <strong>{t('New invite link')}</strong>
              <div className="invite-created-row">
                <input readOnly value={createdUrl} onFocus={(event) => event.target.select()} aria-label={t('Invite link')} />
                <button type="button" className="secondary-action" onClick={() => copy(createdUrl)}>{t('Copy')}</button>
              </div>
            </div>
          )}
          <h3>{t('Existing invites')}</h3>
          {!loaded ? (
            <div className="empty-state" role="status">{t('Loading…')}</div>
          ) : activeInvites.length === 0 ? (
            <div className="empty-state">{invites.length === 0 ? t('No invites yet.') : t('No active invites.')}</div>
          ) : (
            <ul className="invite-list">
              {activeInvites.map((invite) => (
                <li key={invite.id} className={`invite-row invite-${invite.state}`}>
                  <div className="invite-row-main">
                    <span className={`invite-state invite-state-${invite.state}`}>{stateLabel(invite.state)}</span>
                    <span className="invite-note">{invite.note || t('(no note)')}</span>
                  </div>
                  <small>
                    {t('Used {used} of {max}', {
                      used: invite.usedCount,
                      max: invite.maxUses == null ? t('unlimited') : invite.maxUses,
                    })}
                    {' · '}
                    {t('Expires {date}', { date: formatDate(invite.expiresAt) })}
                  </small>
                  <div className="invite-actions">
                    {invite.url ? (
                      <button type="button" className="secondary-action" disabled={busy === invite.id}
                        onClick={() => copy(invite.url)}>
                        {t('Copy link')}
                      </button>
                    ) : (
                      <button type="button" className="secondary-action" disabled={busy === invite.id}
                        onClick={() => setConfirmResetId(invite.id)}>
                        {t('Reset link')}
                      </button>
                    )}
                    <button type="button" className="secondary-action" disabled={busy === invite.id}
                      onClick={() => revoke(invite)}>
                      {busy === invite.id ? t('Revoking…') : t('Revoke')}
                    </button>
                  </div>
                  {confirmResetId === invite.id && (
                    <div className="invite-reset-confirm" role="alert">
                      <span>{t('Resetting makes the old link stop working immediately. Reset now?')}</span>
                      <button type="button" className="danger-action" disabled={busy === invite.id}
                        onClick={() => resetLink(invite)}>
                        {busy === invite.id ? t('Resetting…') : t('Confirm reset')}
                      </button>
                      <button type="button" className="secondary-action" onClick={() => setConfirmResetId('')}>
                        {t('Cancel')}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {notice && <p className="form-notice" role="status">{notice}</p>}
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="dialog-actions">
            <button type="button" className="primary-action" onClick={onClose}>{t('Done')}</button>
          </div>
        </div>
      </section>
    </div>
  )
}
