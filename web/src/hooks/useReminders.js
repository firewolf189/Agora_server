import { useCallback, useEffect, useState } from 'react'
import { api } from '../api.js'
import { useI18n } from '../i18n.jsx'

// Shared reminder list logic: load + snooze/cancel + event log expansion.
// baseFor(reminder) resolves the per-agent management base URL, so the same
// hook serves both the per-agent panel and the cross-agent aggregate view.
// No SSE for reminders: every action reloads the list (409 becomes a notice).
// Server paginates (newest first); fetchList({ page, pageSize }) must forward
// both params and the response carries total/page/pageSize.
const PAGE_SIZE = 20

export function useReminders({ fetchList, baseFor }) {
  const { t } = useI18n()
  const [reminders, setReminders] = useState([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  // reminderId -> events (newest first). Presence of the key means expanded.
  const [logs, setLogs] = useState({})

  // Filter changes (new fetchList identity) reset to the first page.
  useEffect(() => { setPage(1) }, [fetchList])

  // Initial / filter-change / page-change load. Same .then-in-effect pattern
  // as ChannelFilesPanel; a cancelled flag guards against stale responses.
  useEffect(() => {
    let cancelled = false
    fetchList({ page, pageSize: PAGE_SIZE })
      .then((data) => {
        if (cancelled) return
        setReminders(data.reminders || [])
        setTotal(Number(data.total) || 0)
        setError('')
        setLoading(false)
      })
      .catch((reason) => {
        if (cancelled) return
        setError(reason.message)
        setLoading(false)
      })
    return () => { cancelled = true }
  }, [fetchList, page])

  const clearLogs = useCallback(() => setLogs({}), [])

  function goPage(next) {
    setPage(Math.max(1, next))
    setLogs({})
  }

  // Manual refresh / post-action reload.
  async function load() {
    setLoading(true)
    try {
      const data = await fetchList({ page, pageSize: PAGE_SIZE })
      setReminders(data.reminders || [])
      setTotal(Number(data.total) || 0)
      setError('')
    } catch (reason) {
      setError(reason.message)
    } finally {
      setLoading(false)
    }
  }

  async function act(reminder, action, delaySeconds) {
    if (busy) return
    if (action === 'cancel' && !window.confirm(t(
      'Cancel reminder "{title}"? The agent will see this cancellation in its reminder log.',
      { title: reminder.title },
    ))) return
    const base = baseFor(reminder)
    setBusy(`${action}:${reminder.reminderId}`)
    setError('')
    setNotice('')
    try {
      if (action === 'cancel') {
        await api(`${base}/${encodeURIComponent(reminder.reminderId)}`, { method: 'DELETE' })
      } else {
        await api(`${base}/${encodeURIComponent(reminder.reminderId)}/snooze`, {
          method: 'POST',
          body: JSON.stringify({ delaySeconds }),
        })
      }
      setNotice(t(action === 'cancel'
        ? 'Reminder "{title}" was canceled.'
        : 'Reminder "{title}" was snoozed.', { title: reminder.title }))
      setLogs({})
      await load()
    } catch (reason) {
      if (reason.status === 409) {
        // The agent (or another human) changed the reminder first: show the
        // conflict as a notice and reload so the row reflects the new state.
        setNotice(t('The reminder changed on the server; the list was reloaded.'))
        setLogs({})
        await load()
      } else {
        setError(reason.message)
      }
    } finally {
      setBusy('')
    }
  }

  async function toggleLog(reminder) {
    const reminderId = reminder.reminderId
    if (logs[reminderId]) {
      setLogs((prev) => {
        const next = { ...prev }
        delete next[reminderId]
        return next
      })
      return
    }
    try {
      const data = await api(`${baseFor(reminder)}/${encodeURIComponent(reminderId)}/log`)
      // Server returns ascending occurredAt; the list shows newest first.
      setLogs((prev) => ({ ...prev, [reminderId]: (data.events || []).slice().reverse() }))
    } catch (reason) {
      setError(reason.message)
    }
  }

  return { reminders, loading, busy, error, notice, logs, load, act, toggleLog, clearLogs, page, pageSize: PAGE_SIZE, total, goPage }
}