export const TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'closed']

const STATUS_KEYS = {
  todo: 'Todo',
  in_progress: 'In progress',
  in_review: 'In review',
  done: 'Done',
  closed: 'Closed',
}

export function taskStatusLabel(t, status) {
  return t(STATUS_KEYS[status] || status)
}
