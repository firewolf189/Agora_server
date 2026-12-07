import { useCallback, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'
import { useReminders } from '../hooks/useReminders.js'
import ReminderList from './ReminderList.jsx'

// Human observation + stop-loss panel (design: 定时任务ReminderWeb管理设计).
// Creation and content edits stay with the agent CLI; this panel only lists,
// snoozes, cancels and shows the event log. No SSE for reminders: every action
// reloads the list, plus a manual refresh button.
export default function RemindersPanel({ agentId, agentName }) {
  const { t } = useI18n()
  const [showAll, setShowAll] = useState(false)

  const base = `/api/agents/${encodeURIComponent(agentId)}/reminders`
  const fetchList = useCallback(({ page, pageSize }) => {
    const params = new URLSearchParams()
    if (showAll) params.set('all', 'true')
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    return api(`${base}?${params.toString()}`)
  }, [base, showAll])
  const baseFor = useCallback(() => base, [base])
  const {
    reminders, loading, busy, error, notice, logs, load, act, toggleLog, clearLogs,
    page, pageSize, total, goPage,
  } = useReminders({ fetchList, baseFor })
  const pageCount = Math.max(1, Math.ceil(total / pageSize))

  return (
    <div className="reminders-panel">
      <div className="reminders-toolbar">
        <div className="reminders-filter" role="group" aria-label={t('Reminder status filter')}>
          <button type="button" aria-pressed={!showAll} onClick={() => { setShowAll(false); clearLogs() }}>{t('Scheduled')}</button>
          <button type="button" aria-pressed={showAll} onClick={() => { setShowAll(true); clearLogs() }}>{t('All statuses')}</button>
        </div>
        <button type="button" className="secondary-action" onClick={() => load()} disabled={loading}>{t('Refresh')}</button>
      </div>
      <ReminderList reminders={reminders} loading={loading} error={error} notice={notice}
        busy={busy} logs={logs} onAct={act} onToggleLog={toggleLog} fallbackAgentName={agentName} />
      <div className="reminders-pager">
        <span>{t('Total {count} items', { count: total })}</span>
        <button type="button" className="secondary-action" disabled={loading || page <= 1} onClick={() => goPage(page - 1)}>{t('Previous page')}</button>
        <span>{page} / {pageCount}</span>
        <button type="button" className="secondary-action" disabled={loading || page >= pageCount} onClick={() => goPage(page + 1)}>{t('Next page')}</button>
      </div>
    </div>
  )
}