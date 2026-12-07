import { useCallback, useEffect, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'
import ReleaseSyncPanel from './ReleaseSyncPanel.jsx'

// Admin-only page: create accounts, disable/enable access, reset passwords,
// and switch roles. Every mutation re-reads the authoritative list.
export default function AdminUsersView({ currentUser }) {
  const { t } = useI18n()
  const [users, setUsers] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [creating, setCreating] = useState(false)
  const [draft, setDraft] = useState({ email: '', password: '', displayName: '', role: 'member' })
  const [resetTarget, setResetTarget] = useState(null)
  const [resetPassword, setResetPassword] = useState('')
  const [resetPending, setResetPending] = useState(false)
  const [busyId, setBusyId] = useState('')

  const load = useCallback(async () => {
    try {
      const data = await api('/api/admin/users')
      setUsers(data.users || [])
      setError('')
    } catch (reason) {
      setError(reason.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function patchUser(id, patch) {
    setBusyId(id)
    setError('')
    setNotice('')
    try {
      await api(`/api/admin/users/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      })
      await load()
      return true
    } catch (reason) {
      setError(reason.message)
      return false
    } finally {
      setBusyId('')
    }
  }

  async function createUser(event) {
    event.preventDefault()
    setCreating(true)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          email: draft.email.trim(),
          password: draft.password,
          displayName: draft.displayName.trim(),
          role: draft.role,
        }),
      })
      setDraft({ email: '', password: '', displayName: '', role: 'member' })
      setNotice(t('User created.'))
      await load()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setCreating(false)
    }
  }

  async function submitReset(event) {
    event.preventDefault()
    if (!resetTarget) return
    setResetPending(true)
    const ok = await patchUser(resetTarget.id, { password: resetPassword })
    setResetPending(false)
    if (ok) {
      setResetTarget(null)
      setResetPassword('')
      setNotice(t('Password reset. Their other sessions were signed out.'))
    }
  }

  return (
    <div className="admin-users-view">
      <header className="admin-users-header">
        <div><p>{t('Create accounts, disable access, reset passwords, and set roles.')}</p></div>
        <button type="button" className="secondary-action" onClick={() => { setNotice(''); void load() }}>{t('Refresh')}</button>
      </header>
      {notice && <p className="form-notice" role="status">{notice}</p>}
      {error && <div className="form-error" role="alert">{error}</div>}

      <form className="admin-user-create" onSubmit={createUser}>
        <h3>{t('Create user')}</h3>
        <div className="admin-user-create-row">
          <input type="email" value={draft.email} required placeholder={t('Email')} aria-label={t('Email')}
            onChange={(event) => setDraft({ ...draft, email: event.target.value })} />
          <input type="password" value={draft.password} required minLength={8} placeholder={t('Password')} aria-label={t('Password')}
            onChange={(event) => setDraft({ ...draft, password: event.target.value })} />
          <input value={draft.displayName} maxLength={64} placeholder={t('Display name')} aria-label={t('Display name')}
            onChange={(event) => setDraft({ ...draft, displayName: event.target.value })} />
          <select value={draft.role} aria-label={t('Role')} onChange={(event) => setDraft({ ...draft, role: event.target.value })}>
            <option value="member">{t('Member')}</option>
            <option value="admin">{t('Admin')}</option>
          </select>
          <button type="submit" className="primary-action" disabled={creating}>{creating ? t('Creating…') : t('Create user')}</button>
        </div>
        <p className="field-help">{t('At least 8 characters.')}</p>
      </form>

      {loading ? (
        <div className="empty-state" role="status">{t('Loading users…')}</div>
      ) : (
        <table className="admin-users-table">
          <thead>
            <tr>
              <th>{t('Account')}</th>
              <th>{t('Display name')}</th>
              <th>{t('Role')}</th>
              <th>{t('Status')}</th>
              <th>{t('Agents')}</th>
              <th>{t('Created')}</th>
              <th>{t('Actions')}</th>
            </tr>
          </thead>
          <tbody>
            {users.map((user) => (
              <tr key={user.id} className={user.disabled ? 'disabled' : ''}>
                <td><code>{user.username}</code>{user.id === currentUser?.accountId && <small> ({t('You')})</small>}</td>
                <td>{user.displayName || user.username}</td>
                <td>
                  <select value={user.role} aria-label={t('Role of {name}', { name: user.username })}
                    disabled={Boolean(busyId)} onChange={(event) => patchUser(user.id, { role: event.target.value })}>
                    <option value="member">{t('Member')}</option>
                    <option value="admin">{t('Admin')}</option>
                  </select>
                </td>
                <td>{user.disabled ? t('Disabled') : t('Active')}</td>
                <td>{user.agentCount ?? 0}</td>
                <td>{user.createdAt ? new Date(user.createdAt).toLocaleDateString() : '—'}</td>
                <td className="admin-user-actions">
                  <button type="button" className="secondary-action" disabled={Boolean(busyId)}
                    onClick={() => patchUser(user.id, { disabled: !user.disabled })}>
                    {user.disabled ? t('Enable') : t('Disable')}
                  </button>
                  <button type="button" className="secondary-action" disabled={Boolean(busyId)}
                    onClick={() => { setResetTarget(user); setResetPassword(''); setError(''); setNotice('') }}>
                    {t('Reset password')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <ReleaseSyncPanel />

      {resetTarget && (
        <div className="dialog-backdrop">
          <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="reset-password-title">
            <header className="dialog-header">
              <div><h2 id="reset-password-title">{t('Reset password for {name}', { name: resetTarget.username })}</h2>
                <p>{t('Their sessions are signed out after the reset.')}</p></div>
              <button type="button" className="close-panel" onClick={() => setResetTarget(null)} disabled={resetPending}
                aria-label={t('Close reset dialog')}>×</button>
            </header>
            <form className="resource-form" onSubmit={submitReset}>
              <label htmlFor="reset-password">{t('New password')}</label>
              <input id="reset-password" type="password" value={resetPassword} required minLength={8} autoFocus
                autoComplete="new-password" onChange={(event) => setResetPassword(event.target.value)} />
              <p className="field-help">{t('At least 8 characters.')}</p>
              {error && <div className="form-error" role="alert">{error}</div>}
              <div className="dialog-actions">
                <button type="button" className="secondary-action" onClick={() => setResetTarget(null)} disabled={resetPending}>{t('Cancel')}</button>
                <button type="submit" className="primary-action" disabled={resetPending}>{resetPending ? t('Saving…') : t('Reset password')}</button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  )
}