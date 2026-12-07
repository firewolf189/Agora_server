import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'

function formatDate(value, language) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString(language === 'en' ? 'en-US' : 'zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
  })
}

// 邀请加入页：未登录时由 AuthGate 先渲染登录/注册，登录后回到这里。
// 接受成功即入群，进入工作台（频道出现在列表里，历史消息全部可见）。
export default function JoinChannelView({ token, onDone }) {
  const { language, t } = useI18n()
  const [state, setState] = useState({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    api(`/api/invites/${encodeURIComponent(token)}`)
      .then((preview) => {
        if (!cancelled) setState({ status: 'preview', preview })
      })
      .catch((reason) => {
        if (!cancelled) setState({ status: 'error', code: reason.code || 'invite_error' })
      })
    return () => { cancelled = true }
  }, [token])

  async function accept() {
    setState((current) => ({ ...current, status: 'joining', error: '' }))
    try {
      const result = await api(`/api/invites/${encodeURIComponent(token)}/accept`, { method: 'POST' })
      setState((current) => ({
        ...current,
        status: 'joined',
        channelName: result.channelName || current.preview?.channel?.name || '',
      }))
    } catch (reason) {
      setState((current) => ({ ...current, status: 'preview', error: reason.code || 'invite_error' }))
    }
  }

  if (state.status === 'loading') {
    return (
      <div className="app-shell join-shell">
        <div className="join-card empty-state" role="status">{t('Loading invite…')}</div>
      </div>
    )
  }

  if (state.status === 'error') {
    const messages = {
      invite_not_found: t('This invite link is invalid.'),
      invite_revoked: t('This invite link has been revoked.'),
      invite_expired: t('This invite link has expired.'),
      invite_exhausted: t('This invite link has been used up.'),
      channel_not_found: t('The channel no longer exists.'),
      invalid_channel_kind: t('This channel cannot be joined by invite.'),
      network_error: t('Network request failed. Check your connection and retry.'),
    }
    return (
      <div className="app-shell join-shell">
        <section className="join-card" role="alert">
          <h1>{t('Unable to join')}</h1>
          <p>{messages[state.code] || t('The invite could not be loaded. Ask the channel owner for a new link.')}</p>
          <button type="button" className="primary-action" onClick={onDone}>{t('Back to workspace')}</button>
        </section>
      </div>
    )
  }

  if (state.status === 'joined') {
    return (
      <div className="app-shell join-shell">
        <section className="join-card" role="status">
          <h1>{t('Joined {channel}', { channel: `#${state.channelName || ''}` })}</h1>
          <p>{t('You can now read the full history and message the channel.')}</p>
          <button type="button" className="primary-action" onClick={onDone}>{t('Open workspace')}</button>
        </section>
      </div>
    )
  }

  const preview = state.preview || {}
  const channel = preview.channel || {}
  const joining = state.status === 'joining'
  const errorMessage = state.error === 'rate_limited'
    ? t('Too many join attempts. Try again in a moment.')
    : state.error ? t('Joining failed. Try again.') : ''

  return (
    <div className="app-shell join-shell">
      <section className="join-card" aria-labelledby="join-title">
        <header>
          <h1 id="join-title">{t('Join {channel}', { channel: `#${channel.name || 'channel'}` })}</h1>
          {channel.description && <p>{channel.description}</p>}
        </header>
        <dl className="join-meta">
          {preview.inviterName && <div><dt>{t('Invited by')}</dt><dd>@{preview.inviterName}</dd></div>}
          {preview.expiresAt && <div><dt>{t('Expires')}</dt><dd>{formatDate(preview.expiresAt, language)}</dd></div>}
          {preview.oneTime && <div><dt>{t('Link type')}</dt><dd>{t('One-time link')}</dd></div>}
        </dl>
        <p className="join-note">{t('By joining you will see all previous messages in this channel.')}</p>
        {errorMessage && <div className="form-error" role="alert">{errorMessage}</div>}
        {preview.alreadyMember ? (
          <button type="button" className="primary-action" onClick={onDone}>{t('You are already a member')}</button>
        ) : (
          <button type="button" className="primary-action" onClick={accept} disabled={joining}>
            {joining ? t('Joining…') : t('Join channel')}
          </button>
        )}
      </section>
    </div>
  )
}
