import { useEffect, useState } from 'react'
import { api } from '../api.js'
import { clearToken } from '../authToken.js'
import { useI18n } from '../i18n.jsx'
import Avatar from './Avatar.jsx'
import AvatarPicker from './AvatarPicker.jsx'
import DeviceApprovalsDialog from './DeviceApprovalsDialog.jsx'

// Topbar account menu: identity, password change, device approvals, the admin
// settings entry, and sign out.
export default function UserMenu({ user, onLogout, onOpenSettings, onOpenOnboarding, theme, onThemeChange }) {
  const { language, setLanguage, t } = useI18n()
  const [open, setOpen] = useState(false)
  // 语言二级菜单：点「语言」展开，选简体中文/English 后收起整个账号菜单。
  const [languageOpen, setLanguageOpen] = useState(false)
  const [themeOpen, setThemeOpen] = useState(false)
  const [dialog, setDialog] = useState(null)
  // 局部缓存 me：AvatarEditDialog PATCH /api/auth/avatar 成功后立刻刷新顶部按钮，
  // 无需等整页 session 重取。外层 user prop 变化时（登出/切换账号）再同步过来。
  const [me, setMe] = useState(user)
  useEffect(() => { setMe(user) }, [user])
  const label = me?.displayName || me?.name || me?.username || ''

  async function signOut() {
    try {
      await api('/api/auth/logout', { method: 'POST' })
    } catch { /* an already-dead session still signs out locally */ }
    clearToken()
    setOpen(false)
    onLogout()
  }

  return (
    <div className="user-menu">
      <button type="button" className="user-menu-trigger" aria-haspopup="menu" aria-expanded={open}
        aria-label={t('Account menu')} onClick={() => { setOpen((value) => !value); setLanguageOpen(false); setThemeOpen(false) }}>
        <Avatar as="span" className="user-menu-avatar" src={me?.avatarUrl} name={label} aria-hidden="true" />
        <span className="user-menu-name">{label}</span>
      </button>
      {open && (
        <>
          <div className="user-menu-backdrop" onClick={() => { setOpen(false); setLanguageOpen(false) }} />
          <div className="user-menu-dropdown" role="menu" aria-label={t('Account menu')}>
            <div className="user-menu-head">
              <strong>{label}</strong>
              <small>{me?.email || me?.username}</small>
            </div>
            {me?.role === 'admin' && (
              <button type="button" role="menuitem" onClick={() => { setOpen(false); onOpenSettings() }}>{t('Management settings')}</button>
            )}
            <button type="button" role="menuitem" onClick={() => { setOpen(false); onOpenOnboarding?.() }}>{t('Getting started')}</button>
            <button type="button" role="menuitem" onClick={() => { setOpen(false); setDialog('devices') }}>{t('Device approvals')}</button>
            <button type="button" role="menuitem" onClick={() => { setOpen(false); setDialog('avatar') }}>{t('My avatar')}</button>
            <button type="button" role="menuitem" onClick={() => { setOpen(false); setDialog('password') }}>{t('Change password')}</button>
            <button type="button" role="menuitem" onClick={() => { setOpen(false); setDialog('data') }}>{t('Account and data')}</button>
            {/* 语言二级菜单（设备授权下方）：展开选简体中文/English，选中即收起。 */}
            <button type="button" role="menuitem" className="user-menu-language"
              aria-haspopup="menu" aria-expanded={languageOpen}
              onClick={() => setLanguageOpen((value) => !value)}>
              {t('Language')}
              <span className="user-menu-language-arrow" aria-hidden="true">{languageOpen ? '▾' : '▸'}</span>
            </button>
            {languageOpen && (
              <div className="user-menu-language-sub" role="menu" aria-label={t('Language')}>
                {[['zh-CN', t('Simplified Chinese')], ['en', t('English')]].map(([code, text]) => (
                  <button key={code} type="button" role="menuitemradio" aria-checked={language === code}
                    onClick={() => { setLanguage(code); setLanguageOpen(false); setOpen(false) }}>
                    <span className="user-menu-language-check" aria-hidden="true">{language === code ? '✓' : ''}</span>
                    {text}
                  </button>
                ))}
              </div>
            )}
            {onThemeChange && <>
              <button type="button" role="menuitem" className="user-menu-language"
                aria-haspopup="menu" aria-expanded={themeOpen} onClick={() => { setThemeOpen(!themeOpen); setLanguageOpen(false) }}>
                {t('Display mode')} <span className="user-menu-language-arrow" aria-hidden="true">{themeOpen ? '▾' : '▸'}</span>
              </button>
              {themeOpen && <div className="user-menu-language-sub" role="menu" aria-label={t('Display mode')}>
                {[[ 'warm', 'Warm Orange' ], [ 'dark', 'Midnight Black' ], [ 'blue', 'Tech Blue' ]].map(([key, label]) => (
                  <button key={key} type="button" role="menuitemradio" aria-checked={theme === key}
                    onClick={() => { onThemeChange(key); setThemeOpen(false); setOpen(false) }}>
                    <span className="user-menu-language-check" aria-hidden="true">{theme === key ? '✓' : ''}</span>{t(label)}
                  </button>
                ))}
              </div>}
            </>}
            <button type="button" role="menuitem" className="user-menu-signout" onClick={signOut}>{t('Sign out')}</button>
          </div>
        </>
      )}
      {dialog === 'password' && <ChangePasswordDialog onClose={() => setDialog(null)} />}
      {dialog === 'devices' && <DeviceApprovalsDialog onClose={() => setDialog(null)} />}
      {dialog === 'data' && <AccountDataDialog onClose={() => setDialog(null)} />}
      {dialog === 'avatar' && <AvatarEditDialog me={me} onSaved={setMe} onClose={() => setDialog(null)} />}
    </div>
  )
}

function AccountDataDialog({ onClose }) {
  const { t } = useI18n()
  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="account-data-title">
        <header className="dialog-header">
          <div><h2 id="account-data-title">{t('Account and data')}</h2></div>
          <button type="button" className="close-panel" onClick={onClose} aria-label={t('Close')}>×</button>
        </header>
        <div className="resource-form">
          <p>{t('To access, correct, or delete your personal data, contact the operator.')}</p>
          <p>
            <a href="/docs/隐私政策.html" target="_blank" rel="noopener noreferrer">{t('Privacy Policy')}</a>
          </p>
          <div className="dialog-actions"><button type="button" className="primary-action" onClick={onClose}>{t('Done')}</button></div>
        </div>
      </section>
    </div>
  )
}

function ChangePasswordDialog({ onClose }) {
  const { t } = useI18n()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)

  async function submit(event) {
    event.preventDefault()
    setPending(true)
    setError('')
    try {
      await api('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      })
      setDone(true)
    } catch (reason) {
      setError(reason.message)
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="change-password-title">
        <header className="dialog-header">
          <div><h2 id="change-password-title">{t('Change password')}</h2><p>{t('Other sessions are signed out after a password change.')}</p></div>
          <button type="button" className="close-panel" onClick={onClose} disabled={pending} aria-label={t('Close password dialog')}>×</button>
        </header>
        {done ? (
          <div className="resource-form">
            <p className="form-notice" role="status">{t('Password changed.')}</p>
            <div className="dialog-actions"><button type="button" className="primary-action" onClick={onClose}>{t('Done')}</button></div>
          </div>
        ) : (
          <form className="resource-form" onSubmit={submit}>
            <label htmlFor="current-password">{t('Current password')}</label>
            <input id="current-password" type="password" value={currentPassword} required autoFocus
              autoComplete="current-password" onChange={(event) => { setCurrentPassword(event.target.value); setError('') }} />
            <label htmlFor="new-password">{t('New password')}</label>
            <input id="new-password" type="password" value={newPassword} required minLength={8}
              autoComplete="new-password" onChange={(event) => { setNewPassword(event.target.value); setError('') }} />
            <p className="field-help">{t('At least 8 characters.')}</p>
            {error && <div className="form-error" role="alert">{error}</div>}
            <div className="dialog-actions">
              <button type="button" className="secondary-action" onClick={onClose} disabled={pending}>{t('Cancel')}</button>
              <button type="submit" className="primary-action" disabled={pending}>{pending ? t('Saving…') : t('Save changes')}</button>
            </div>
          </form>
        )}
      </section>
    </div>
  )
}
// 人类头像编辑对话框：与 Agent 头像共用一份预设白名单 (AGENT_AVATAR_PRESETS) + 上传
// 通道 (avatarUpload.js)。allowEmpty 打开，默认槽点一下就 POST avatarUrl=""，服务端
// humanAvatarValue 落 null → 前端 Avatar 回落首字母（原行为）。保存成功后由
// onSaved(next.user) 把 publicUser 结果回传给上层刷新 me state，无需整页重取。
function AvatarEditDialog({ me, onSaved, onClose }) {
  const { t } = useI18n()
  const [value, setValue] = useState(me?.avatarUrl || '')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)

  async function submit(event) {
    event.preventDefault()
    setPending(true)
    setError('')
    try {
      const result = await api('/api/auth/avatar', {
        method: 'PATCH',
        body: JSON.stringify({ avatarUrl: value || '' }),
      })
      if (result?.user) onSaved(result.user)
      setDone(true)
    } catch (reason) {
      setError(reason.message)
    } finally {
      setPending(false)
    }
  }

  const initial = (me?.displayName || me?.name || me?.username || '?').slice(0, 1).toUpperCase()

  return (
    <div className="dialog-backdrop">
      <section className="resource-dialog" role="dialog" aria-modal="true" aria-labelledby="avatar-edit-title">
        <header className="dialog-header">
          <div><h2 id="avatar-edit-title">{t('My avatar')}</h2><p>{t('Pick a preset or upload your own. Clear to fall back to your initial.')}</p></div>
          <button type="button" className="close-panel" onClick={onClose} disabled={pending} aria-label={t('Close avatar dialog')}>×</button>
        </header>
        {done ? (
          <div className="resource-form">
            <p className="form-notice" role="status">{t('Avatar saved.')}</p>
            <div className="dialog-actions"><button type="button" className="primary-action" onClick={onClose}>{t('Done')}</button></div>
          </div>
        ) : (
          <form className="resource-form" onSubmit={submit}>
            <label>{t('Avatar')}</label>
            <AvatarPicker value={value} onChange={setValue} allowEmpty emptyLabel={initial} />
            <p className="field-help">{t('Choose a preset avatar or upload your own.')}</p>
            {error && <div className="form-error" role="alert">{error}</div>}
            <div className="dialog-actions">
              <button type="button" className="secondary-action" onClick={onClose} disabled={pending}>{t('Cancel')}</button>
              <button type="submit" className="primary-action" disabled={pending}>{pending ? t('Saving…') : t('Save changes')}</button>
            </div>
          </form>
        )}
      </section>
    </div>
  )
}
