import { useCallback, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'
import { agentDisplayName } from '../presence.js'
import { useReminders } from '../hooks/useReminders.js'
import ReminderList from './ReminderList.jsx'

// Top-level cross-agent reminder page (nav tab right after Chat). Lists every
// reminder of the current user's agents (admin: all agents) with an agent
// filter; actions reuse the per-agent management routes via ownerAgentId.
export default function RemindersView({ agents }) {
  const { t } = useI18n()
  const [agentFilter, setAgentFilter] = useState('')
  const [showAll, setShowAll] = useState(false)

  const fetchList = useCallback(({ page, pageSize }) => {
    const params = new URLSearchParams()
    if (showAll) params.set('all', 'true')
    if (agentFilter) params.set('agentId', agentFilter)
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    return api(`/api/reminders?${params.toString()}`)
  }, [agentFilter, showAll])
  const baseFor = useCallback(
    (reminder) => `/api/agents/${encodeURIComponent(reminder.ownerAgentId)}/reminders`,
    [],
  )
  const {
    reminders, loading, busy, error, notice, logs, load, act, toggleLog, clearLogs,
    page, pageSize, total, goPage,
  } = useReminders({ fetchList, baseFor })
  const pageCount = Math.max(1, Math.ceil(total / pageSize))

  function selectAgent(value) {
    setAgentFilter(value)
    clearLogs()
  }
  function selectStatus(all) {
    setShowAll(all)
    clearLogs()
  }

  return (
    <div className="reminders-view">
      <header className="resource-page-header">
        <div>
          <h1>{t('Reminders')}</h1>
          <p>{t('All reminders across your agents. Observe and stop them here.')}</p>
        </div>
      </header>
      <div className="reminders-view-body">
        <div className="reminders-toolbar">
          <select className="reminders-agent-filter" aria-label={t('Agent filter')}
            value={agentFilter} onChange={(event) => selectAgent(event.target.value)}>
            <option value="">{t('All agents')}</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>{agentDisplayName(agent)}</option>
            ))}
          </select>
          <div className="reminders-filter" role="group" aria-label={t('Reminder status filter')}>
            <button type="button" aria-pressed={!showAll} onClick={() => selectStatus(false)}>{t('Scheduled')}</button>
            <button type="button" aria-pressed={showAll} onClick={() => selectStatus(true)}>{t('All statuses')}</button>
          </div>
          <button type="button" className="secondary-action" onClick={() => load()} disabled={loading}>{t('Refresh')}</button>
        </div>
        <ReminderList reminders={reminders} loading={loading} error={error} notice={notice}
          busy={busy} logs={logs} onAct={act} onToggleLog={toggleLog} />
        <div className="reminders-pager">
          <span>{t('Total {count} items', { count: total })}</span>
          <button type="button" className="secondary-action" disabled={loading || page <= 1}
            onClick={() => goPage(page - 1)}>{t('Previous page')}</button>
          <span>{page} / {pageCount}</span>
          <button type="button" className="secondary-action" disabled={loading || page >= pageCount}
            onClick={() => goPage(page + 1)}>{t('Next page')}</button>
        </div>
      </div>
    </div>
  )
}