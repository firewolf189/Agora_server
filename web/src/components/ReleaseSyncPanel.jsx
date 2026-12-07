import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'

// 管理端「客户端发布源」卡片：展示本地 releases 现态与 cli-hub 元数据，
// admin 触发 cli-hub → releases 同步（后台单飞任务，1.5s 轮询进度）。
// cli-hub 不可达（如公网部署）时降级：只读展示本地版本，禁用同步入口。
const MB = 1024 * 1024

function formatMb(bytes) {
  return (bytes / MB).toFixed(1)
}

export default function ReleaseSyncPanel() {
  const { t } = useI18n()
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [version, setVersion] = useState('')
  const [channel, setChannel] = useState('stable')
  const [starting, setStarting] = useState(false)
  const prefilled = useRef(false)
  const lastJobState = useRef(null)

  const load = useCallback(async () => {
    try {
      const data = await api('/api/admin/releases/status')
      // 任务终态跃迁时给一次性反馈（轮询期间不重复弹）
      if (lastJobState.current === 'running' && data.job?.state === 'success') {
        setNotice(t('Synced {version} to the release source. Effective immediately, no restart needed.', { version: data.job.version }))
      }
      if (lastJobState.current === 'running' && data.job?.state === 'failed') {
        setError(data.job.error || t('Sync failed.'))
      }
      lastJobState.current = data.job?.state || null
      setStatus(data)
      if (!prefilled.current && data.cliHub?.stableVersion) {
        setVersion(data.cliHub.stableVersion)
        prefilled.current = true
      }
      return data
    } catch (reason) {
      setError(reason.message)
      return null
    }
  }, [t])

  useEffect(() => { void load() }, [load])

  const running = status?.job?.state === 'running'
  useEffect(() => {
    if (!running) return undefined
    const timer = setInterval(() => { void load() }, 1500)
    return () => clearInterval(timer)
  }, [running, load])

  async function startSync(event) {
    event.preventDefault()
    setStarting(true)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/releases/sync', {
        method: 'POST',
        body: JSON.stringify({ version: version.trim(), channel }),
      })
      await load()
    } catch (reason) {
      setError(reason.message)
    } finally {
      setStarting(false)
    }
  }

  const job = status?.job
  const cliHub = status?.cliHub
  const reachable = Boolean(cliHub?.reachable)

  return (
    <section className="release-sync-panel">
      <h3>{t('Client release source')}</h3>
      {notice && <p className="form-notice" role="status">{notice}</p>}
      {error && <div className="form-error" role="alert">{error}</div>}
      {!status ? (
        <div className="empty-state" role="status">{t('Loading release status…')}</div>
      ) : (
        <>
          <div className="release-sync-meta">
            <span>{status.local?.currentVersion
              ? t('Current release: {version}', { version: status.local.currentVersion })
              : t('No release yet')}</span>
            {status.local?.versions?.length > 0 && (
              <span className="release-sync-versions">{t('On-disk versions: {versions}', { versions: status.local.versions.join(', ') })}</span>
            )}
            {reachable ? (
              <span>{t('cli-hub stable: {version}', { version: cliHub.stableVersion || '—' })}
                {cliHub.betas?.length > 0 && ` · beta: ${cliHub.betas.join(', ')}`}</span>
            ) : (
              <span className="release-sync-unreachable">{t('cli-hub unreachable ({error}). Sync is disabled on this machine.', { error: cliHub?.error || 'network' })}</span>
            )}
          </div>
          <form className="release-sync-form" onSubmit={startSync}>
            <input value={version} required pattern="\d+\.\d+\.\d+" placeholder="1.1.5"
              aria-label={t('Version')} disabled={!reachable || running}
              onChange={(event) => setVersion(event.target.value)} />
            <select value={channel} aria-label={t('Channel')} disabled={!reachable || running}
              onChange={(event) => setChannel(event.target.value)}>
              <option value="stable">stable</option>
              <option value="beta">beta</option>
            </select>
            <button type="submit" className="primary-action" disabled={!reachable || running || starting}>
              {running ? t('Syncing…') : t('Sync to release source')}
            </button>
          </form>
          {job && (
            <div className="release-sync-job">
              <p className="release-sync-job-head">
                {t('Last sync: {version} ({channel}) by {operator}', { version: job.version, channel: job.channel, operator: job.operator })}
                {' — '}
                {job.state === 'running' ? t('Syncing…') : job.state === 'success' ? t('done') : t('failed')}
              </p>
              {Object.entries(job.targets || {}).map(([platformKey, target]) => (
                <div key={platformKey} className="release-sync-target">
                  <code>{platformKey}</code>
                  <span>{target.phase === 'done'
                    ? `${t('done')} · ${formatMb(target.size || target.bytes)} MB · sha256 ${(target.sha256 || '').slice(0, 12)}…`
                    : target.phase === 'failed'
                      ? `${t('failed')}: ${target.error || ''}`
                      : target.phase === 'downloading'
                        ? `${t('downloading')} · ${formatMb(target.bytes || 0)} MB`
                        : t('pending')}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  )
}