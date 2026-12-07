import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api.js'
import { getToken } from '../authToken.js'
import { useI18n } from '../i18n.jsx'

function beijingToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function shiftWeek(dateText, weeks) {
  const [y, m, d] = dateText.split('-').map(Number)
  const shifted = Date.UTC(y, m - 1, d) + weeks * 7 * 24 * 3600 * 1000
  return new Date(shifted).toISOString().slice(0, 10)
}

export default function MetricsView() {
  const { t } = useI18n()
  const [week, setWeek] = useState(beijingToday)
  const [reload, setReload] = useState(0)
  const [metrics, setMetrics] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const next = await api(`/api/admin/metrics?week=${week}`)
      setMetrics(next)
      setError('')
    } catch (cause) {
      setError(cause.message || t('Failed to load metrics.'))
    } finally {
      setLoading(false)
    }
  }, [week, reload, t])

  useEffect(() => { void load() }, [load])

  // 点「本周」时 week 可能已是同一天，靠 reload 递增强制重新请求。
  const changeWeek = useCallback((next) => {
    setError('')
    setLoading(true)
    setWeek(next)
    setReload((count) => count + 1)
  }, [])

  const retry = useCallback(() => {
    setError('')
    setLoading(true)
    setReload((count) => count + 1)
  }, [])

  const exportCsv = useCallback(async () => {
    try {
      const response = await fetch(`/api/admin/metrics/export.csv?week=${week}`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      })
      if (!response.ok) throw new Error(`${response.status}`)
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = `agora-metrics-${metrics?.week?.start || week}.csv`
      link.click()
      URL.revokeObjectURL(url)
    } catch {
      setError(t('Failed to export CSV.'))
    }
  }, [week, metrics, t])

  const cards = useMemo(() => metrics ? [
    { key: 'registrations', label: t('Registrations'), value: metrics.totals.registrations },
    { key: 'effective', label: t('Effective signups'), value: metrics.totals.effective },
    { key: 'activated', label: t('Activated'), value: metrics.totals.activated },
    { key: 'activeUsers', label: t('Weekly active users'), value: metrics.activeUsers },
    { key: 'tasksCreated', label: t('Tasks created this week'), value: metrics.tasks.created },
    { key: 'tasksAccepted', label: t('Tasks accepted this week'), value: metrics.tasks.accepted },
  ] : [], [metrics, t])

  return (
    <div className="metrics-view">
      <header className="resource-page-header">
        <div>
          <h1>{t('Operations dashboard')}</h1>
          <p>{t('Weekly metrics in Beijing time, aligned with the tracking plan.')}</p>
        </div>
        <div className="metrics-actions">
          <button type="button" className="secondary-action" onClick={() => changeWeek(shiftWeek(week, -1))}>{t('Previous week')}</button>
          <button type="button" className="secondary-action" onClick={() => changeWeek(beijingToday())}>{t('This week')}</button>
          <button type="button" className="secondary-action" onClick={() => changeWeek(shiftWeek(week, 1))}>{t('Next week')}</button>
          <button type="button" className="primary-action" onClick={exportCsv} disabled={!metrics}>{t('Export CSV')}</button>
        </div>
      </header>

      {error && (
        <div className="app-error error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="secondary-action" onClick={retry}>{t('Retry')}</button>
        </div>
      )}
      {loading ? (
        <div className="empty-state"><strong>{t('Loading metrics…')}</strong></div>
      ) : metrics ? (
        <div className="metrics-body">
          <div className="metrics-week">{metrics.week.start} → {metrics.week.end}（{metrics.week.timezone}）</div>
          <div className="metrics-cards">
            {cards.map((card) => (
              <div key={card.key} className="metrics-card">
                <span>{card.label}</span>
                <strong>{card.value}</strong>
              </div>
            ))}
          </div>

          <section className="metrics-section">
            <h2>{t('W4 retention')}</h2>
            <p>{t('Eligible {eligible} · Retained {retained} · Pending {pending}', {
              eligible: metrics.retentionW4.eligible,
              retained: metrics.retentionW4.retained,
              pending: metrics.retentionW4.pending,
            })}</p>
          </section>

          <section className="metrics-section">
            <h2>{t('By day')}</h2>
            <table className="metrics-table">
              <thead><tr><th>{t('Date')}</th><th>{t('Registrations')}</th><th>{t('Effective signups')}</th><th>{t('Activated')}</th></tr></thead>
              <tbody>
                {metrics.daily.map((row) => (
                  <tr key={row.date}><td>{row.date}</td><td>{row.registrations}</td><td>{row.effective}</td><td>{row.activated}</td></tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="metrics-section">
            <h2>{t('By channel')}</h2>
            <table className="metrics-table">
              <thead><tr><th>{t('Source')}</th><th>{t('Registrations')}</th><th>{t('Effective signups')}</th><th>{t('Activated')}</th></tr></thead>
              <tbody>
                {metrics.channels.length === 0 ? (
                  <tr><td colSpan="4" className="metrics-empty">{t('No data for this week.')}</td></tr>
                ) : metrics.channels.map((row) => (
                  <tr key={row.source}><td>{row.source}</td><td>{row.registrations}</td><td>{row.effective}</td><td>{row.activated}</td></tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="metrics-section">
            <h2>{t('By country')}</h2>
            <table className="metrics-table">
              <thead><tr><th>{t('Country')}</th><th>{t('Registrations')}</th></tr></thead>
              <tbody>
                {metrics.countries.length === 0 ? (
                  <tr><td colSpan="2" className="metrics-empty">{t('No data for this week.')}</td></tr>
                ) : metrics.countries.map((row) => (
                  <tr key={row.country}><td>{row.country}</td><td>{row.registrations}</td></tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      ) : error ? null : (
        <div className="empty-state"><strong>{t('No data for this week.')}</strong></div>
      )}
    </div>
  )
}
