import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { copyText } from '../clipboard.js'
import { errorText } from '../errorText.js'
import { useI18n } from '../i18n.jsx'

function shareTargetLabel(channel) {
  if (!channel) return ''
  if (channel.kind === 'dm') return `@${channel.name}`
  if (channel.kind === 'thread') return `Thread ${channel.shortId || ''}`.trim()
  return `#${channel.name}`
}

// 只读分享：GET 复用已有链接（每会话一条），POST 首次生成，DELETE 停止分享。
// 链接只授予读取能力：页面无输入框，服务端也没有任何基于分享 token 的写接口。
export default function ShareDialog({ channel, onClose }) {
  const { t } = useI18n()
  const [share, setShare] = useState(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    let cancelled = false
    api(`/api/channels/${encodeURIComponent(channel.id)}/shares`)
      .then((data) => {
        if (cancelled) return
        setShare(data.share || null)
        setError('')
      })
      .catch((reason) => {
        if (!cancelled) setError(errorText(t, reason))
      })
      .finally(() => {
        if (!cancelled) setLoaded(true)
      })
    return () => { cancelled = true }
  }, [channel.id, t])

  async function create() {
    setBusy('create')
    setError('')
    setNotice('')
    try {
      const data = await api(`/api/channels/${encodeURIComponent(channel.id)}/shares`, { method: 'POST' })
      setShare(data.share)
    } catch (reason) {
      setError(errorText(t, reason))
    } finally {
      setBusy('')
    }
  }

  async function stop() {
    if (!share) return
    setBusy('stop')
    setError('')
    setNotice('')
    try {
      await api(
        `/api/channels/${encodeURIComponent(channel.id)}/shares/${encodeURIComponent(share.id)}`,
        { method: 'DELETE' },
      )
      setShare(null)
      setNotice(t('Sharing stopped. The previous link no longer works.'))
    } catch (reason) {
      setError(errorText(t, reason))
    } finally {
      setBusy('')
    }
  }

  async function copy(url) {
    if (await copyText(url)) setNotice(t('Share link copied.'))
    else setNotice(t('Copy failed. Select the link and copy it manually.'))
  }

  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog share-dialog" role="dialog" aria-modal="true" aria-labelledby="share-dialog-title">
        <header className="dialog-header">
          <div>
            <h2 id="share-dialog-title">{t('Share {target}', { target: shareTargetLabel(channel) })}</h2>
            <p>{t('Anyone signed in who opens the link can read this conversation but cannot reply. They are not added as a member.')}</p>
          </div>
          <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close share dialog')}>×</button>
        </header>
        <div className="share-dialog-body">
          {!loaded && <div className="empty-state" role="status">{t('Loading share link…')}</div>}
          {loaded && !share && (
            <div className="share-empty">
              <p>{t('This conversation is not shared yet.')}</p>
              <button type="button" className="primary-action" onClick={create} disabled={Boolean(busy)}>
                {busy === 'create' ? t('Creating link…') : t('Create share link')}
              </button>
            </div>
          )}
          {share && (
            <>
              <label className="share-link-label" htmlFor="share-link-input">{t('Read-only link')}</label>
              <div className="share-link-row">
                <input id="share-link-input" type="text" readOnly value={share.url || ''}
                  onFocus={(event) => event.target.select()} />
                <button type="button" className="primary-action" onClick={() => copy(share.url)} disabled={!share.url}>
                  {t('Copy link')}
                </button>
              </div>
              <p className="share-meta">
                {share.createdBy?.displayName
                  ? t('Shared by {name}', { name: share.createdBy.displayName })
                  : null}
              </p>
              {share.canRevoke && (
                <button type="button" className="danger-action" onClick={stop} disabled={Boolean(busy)}>
                  {busy === 'stop' ? t('Stopping…') : t('Stop sharing')}
                </button>
              )}
              {!share.canRevoke && <p className="share-meta">{t('Only the sharer, the channel owner or an admin can stop sharing.')}</p>}
            </>
          )}
          {error && <div className="form-error" role="alert">{error}</div>}
          {notice && <div className="notice-banner" role="status">{notice}</div>}
        </div>
      </section>
    </div>
  )
}
