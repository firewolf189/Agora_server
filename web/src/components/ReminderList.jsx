import { useI18n } from '../i18n.jsx'

// Shared reminder row rendering for the per-agent panel and the top-level
// aggregate view. Rows carry agentName only in aggregate mode; the panel
// passes fallbackAgentName for actor labels instead.
const SNOOZE_PRESETS = [
  { label: 'Snooze 15m', seconds: 900 },
  { label: 'Snooze 1h', seconds: 3600 },
  { label: 'Snooze 1d', seconds: 86400 },
]

function formatTime(value, language, t) {
  if (!value) return t('Never')
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(language)
}

export default function ReminderList({
  reminders, loading, error, notice, busy, logs,
  onAct, onToggleLog, fallbackAgentName = '',
}) {
  const { language, t } = useI18n()

  function actorLabel(event, reminder) {
    if (event.actorType === 'agent') {
      const name = reminder.agentName || fallbackAgentName
      return name ? `@${name}` : t('agent')
    }
    if (event.actorType === 'human') {
      const name = event.actorName || String(event.actorId || '').slice(0, 8)
      return `${t('human')} ${name}`
    }
    return t('system')
  }

  return (
    <>
      {error && <div className="error-banner" role="alert">{error}</div>}
      {notice && <div className="resource-notice" role="status">{notice}</div>}
      {loading && !reminders.length && <p className="reminders-empty">{t('Loading reminders…')}</p>}
      {!loading && !reminders.length && !error && <p className="reminders-empty">{t('No reminders')}</p>}
      <ul className="reminders-list">
        {reminders.map((reminder) => (
          <li key={reminder.reminderId} className="reminder-row">
            <div className="reminder-head">
              <strong>
                {reminder.agentName && <span className="reminder-agent">@{reminder.agentName}</span>}
                {reminder.title}
              </strong>
              <span className={`reminder-status ${reminder.status}`}>{t(reminder.status)}</span>
            </div>
            <div className="reminder-meta">
              <span>{reminder.recurrence?.description || t('One-shot')}</span>
              <span>{t('Next fire')}: {formatTime(reminder.fireAt, language, t)}</span>
              {reminder.firedAt && <span>{t('Fired at')}: {formatTime(reminder.firedAt, language, t)}</span>}
              {reminder.msgRef && <span>{reminder.msgRef}</span>}
            </div>
            {reminder.status === 'scheduled' && (
              <div className="reminder-actions">
                {SNOOZE_PRESETS.map((preset) => (
                  <button type="button" key={preset.seconds} className="secondary-action"
                    disabled={Boolean(busy)} onClick={() => onAct(reminder, 'snooze', preset.seconds)}>
                    {busy === `snooze:${reminder.reminderId}` ? t('Saving…') : t(preset.label)}
                  </button>
                ))}
                <button type="button" className="resource-danger" disabled={Boolean(busy)}
                  onClick={() => onAct(reminder, 'cancel')}>
                  {busy === `cancel:${reminder.reminderId}` ? t('Deleting…') : t('Cancel reminder')}
                </button>
              </div>
            )}
            <button type="button" className="reminder-log-toggle"
              aria-expanded={Boolean(logs[reminder.reminderId])}
              onClick={() => onToggleLog(reminder)}>
              {logs[reminder.reminderId] ? t('Hide log') : t('Event log')}
            </button>
            {logs[reminder.reminderId] && (
              <ul className="reminder-events">
                {logs[reminder.reminderId].map((event) => (
                  <li key={event.eventId}>
                    <span>{formatTime(event.occurredAt, language, t)}</span>
                    <span>{t(`event.${event.eventType}`)}</span>
                    <span>{actorLabel(event, reminder)}</span>
                    {event.nextFireAt && <span>{t('Next fire')}: {formatTime(event.nextFireAt, language, t)}</span>}
                    {event.metadata && <code>{JSON.stringify(event.metadata)}</code>}
                  </li>
                ))}
                {!logs[reminder.reminderId].length && <li>{t('No events yet.')}</li>}
              </ul>
            )}
          </li>
        ))}
      </ul>
      <p className="resource-footnote">{t('Agents create reminders via the CLI. This panel observes and stops them.')}</p>
    </>
  )
}