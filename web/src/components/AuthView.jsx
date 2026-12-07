import { useState } from 'react'
import { api } from '../api.js'
import { setToken } from '../authToken.js'
import { useI18n } from '../i18n.jsx'
import { collectAttribution, clearAttribution } from '../attribution.js'

// Full-screen sign-in / self-service registration. A successful call returns
// { token, user }; the token is persisted before the workspace mounts so every
// later request and SSE stream can carry it.
export default function AuthView({ onAuthenticated }) {
  const { language, setLanguage, t } = useI18n()
  const [mode, setMode] = useState('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [agreed, setAgreed] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  function switchMode(next) {
    setMode(next)
    setError('')
  }

  async function submit(event) {
    event.preventDefault()
    if (mode === 'register' && !agreed) {
      setError(t('Please accept the Terms of Service and Privacy Policy first.'))
      return
    }
    setPending(true)
    setError('')
    try {
      const path = mode === 'login' ? '/api/auth/login' : '/api/auth/register'
      let body
      if (mode === 'login') {
        body = { username: email.trim(), password }
      } else {
        const attribution = collectAttribution()
        body = {
          email: email.trim(),
          password,
          displayName: displayName.trim(),
          acceptedTerms: agreed,
          ...(attribution ? { attribution } : {}),
        }
      }
      const data = await api(path, { method: 'POST', body: JSON.stringify(body) })
      if (mode === 'register') clearAttribution()
      setToken(data.token)
      onAuthenticated(data.user, { freshSignup: mode === 'register' })
    } catch (reason) {
      setError(reason.message)
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="auth-screen">
      <section className="auth-card" aria-label={t('Sign in to Agora')}>
        <header className="auth-brand">
          <img className="brand-mark" src={`${import.meta.env.BASE_URL}agora-mark.png`} alt="" />
          <div><strong>Agora</strong><span>{t('Your own workspace: your agents, your channels.')}</span></div>
        </header>
        <div className="auth-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={mode === 'login'}
            className={mode === 'login' ? 'selected' : ''} onClick={() => switchMode('login')}>{t('Sign in')}</button>
          <button type="button" role="tab" aria-selected={mode === 'register'}
            className={mode === 'register' ? 'selected' : ''} onClick={() => switchMode('register')}>{t('Register')}</button>
        </div>
        <form className="auth-form" onSubmit={submit}>
          <label htmlFor="auth-email">{mode === 'login' ? t('Email or username') : t('Email')}</label>
          <input id="auth-email" type={mode === 'login' ? 'text' : 'email'} value={email} autoComplete="username" required autoFocus
            onChange={(event) => { setEmail(event.target.value); setError('') }}
            placeholder="you@example.com" />
          {mode === 'register' && <p className="field-help">{t('Your email is your login account. The display name is only shown in the UI.')}</p>}
          <label htmlFor="auth-password">{t('Password')}</label>
          <input id="auth-password" type="password" value={password} required minLength={mode === 'register' ? 8 : undefined}
            autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            onChange={(event) => { setPassword(event.target.value); setError('') }} />
          {mode === 'register' && <p className="field-help">{t('At least 8 characters.')}</p>}
          {mode === 'register' && (
            <>
              <label htmlFor="auth-display-name">{t('Display name')} <small>({t('optional')})</small></label>
              <input id="auth-display-name" value={displayName} maxLength={64}
                onChange={(event) => { setDisplayName(event.target.value); setError('') }} />
              <label className="auth-consent">
                <input type="checkbox" checked={agreed}
                  onChange={(event) => { setAgreed(event.target.checked); setError('') }} />
                <span>
                  {t('I have read and agree to the')}{' '}
                  <a href="/docs/服务条款.html" target="_blank" rel="noopener noreferrer">{t('Terms of Service')}</a>
                  {' '}{t('and')}{' '}
                  <a href="/docs/隐私政策.html" target="_blank" rel="noopener noreferrer">{t('Privacy Policy')}</a>
                </span>
              </label>
            </>
          )}
          {error && <div className="form-error" role="alert">{error}</div>}
          <button type="submit" className="primary-action" disabled={pending || (mode === 'register' && !agreed)}>
            {pending
              ? (mode === 'login' ? t('Signing in…') : t('Registering…'))
              : (mode === 'login' ? t('Sign in') : t('Create your account'))}
          </button>
        </form>
        <footer className="auth-footer">
          <span>{mode === 'login' ? t('No account yet?') : t('Already have an account?')}</span>
          <button type="button" className="text-button"
            onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}>
            {mode === 'login' ? t('Register') : t('Sign in')}
          </button>
          <div className="auth-legal-links">
            <a href="/docs/服务条款.html" target="_blank" rel="noopener noreferrer">{t('Terms of Service')}</a>
            <span aria-hidden="true">·</span>
            <a href="/docs/隐私政策.html" target="_blank" rel="noopener noreferrer">{t('Privacy Policy')}</a>
          </div>
          <select className="language-switch" aria-label={t('Language')} value={language}
            onChange={(event) => setLanguage(event.target.value)}>
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
        </footer>
      </section>
    </div>
  )
}