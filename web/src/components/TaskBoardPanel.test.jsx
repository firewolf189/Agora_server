import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n.jsx'
import TaskBoardPanel from './TaskBoardPanel.jsx'

const channel = { id: 'channel-1', name: '研发协作', kind: 'public', ownerId: 'user-owner', taskStats: { total: 2, inReview: 1 } }
const reviewer = { id: 'user-reviewer', role: 'member', displayName: '验收人' }

function task(overrides = {}) {
  return {
    taskNumber: 1,
    status: 'in_review',
    title: '碰撞检测',
    description: '实现基础碰撞检测',
    revision: 3,
    claimedById: 'agent-1',
    claimedByType: 'agent',
    claimedByName: '研发甲',
    assigneeLeft: false,
    createdById: 'agent-1',
    createdByType: 'agent',
    createdByName: '研发甲',
    messageId: 'message-1',
    messageSeq: 12,
    messageDeleted: false,
    createdAt: '2026-12-07T02:00:00.000Z',
    updatedAt: '2026-12-07T03:00:00.000Z',
    ...overrides,
  }
}

function detailEvents() {
  return [
    { id: 'e1', seq: 1, eventType: 'created', actorName: '研发甲', payload: { title: '碰撞检测' }, createdAt: '2026-12-07T02:00:00.000Z' },
    { id: 'e2', seq: 2, eventType: 'status_changed', actorName: '研发甲', payload: { from: 'todo', to: 'in_progress' }, createdAt: '2026-12-07T02:30:00.000Z' },
    { id: 'e3', seq: 3, eventType: 'submitted', actorName: '研发甲', payload: { conclusion: '已补边界用例' }, createdAt: '2026-12-07T03:00:00.000Z' },
  ]
}

function json(body, status = 200) {
  return { ok: status < 400, status, text: async () => JSON.stringify(body) }
}

function stubApi(handler) {
  const fetchMock = vi.fn(async (url, options = {}) => handler(String(url), options))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function listHandler(tasksByStatus = {}) {
  return (url) => {
    if (/\/tasks\?status=/.test(url)) {
      const status = new URL(url, 'http://localhost').searchParams.get('status')
      const tasks = status === 'all' ? Object.values(tasksByStatus).flat() : tasksByStatus[status] || []
      const all = Object.values(tasksByStatus).flat()
      return json({ tasks, stats: { total: all.length, inReview: all.filter((item) => item.status === 'in_review').length } })
    }
    if (/\/tasks\/\d+$/.test(url)) {
      return json({ task: task(), events: detailEvents() })
    }
    return json({ code: 'not_found' }, 404)
  }
}

function panel(props = {}) {
  return <I18nProvider><TaskBoardPanel channel={channel} currentUser={reviewer} {...props} /></I18nProvider>
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('task board panel', () => {
  it('lists tasks by status, filters, and opens the detail drawer with timeline', async () => {
    const user = userEvent.setup()
    const locate = vi.fn()
    stubApi(listHandler({
      in_review: [task()],
      todo: [task({ taskNumber: 2, status: 'todo', title: '补文档', claimedById: null, claimedByName: null })],
    }))
    render(panel({ onLocateMessage: locate }))

    expect(await screen.findByText('#1 碰撞检测')).toBeInTheDocument()
    expect(screen.getByText('#2 补文档')).toBeInTheDocument()
    expect(screen.getByText('2 tasks · 1 waiting for acceptance')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /^Todo/ }))
    await waitFor(() => expect(screen.queryByText('#1 碰撞检测')).not.toBeInTheDocument())
    expect(screen.getByText('#2 补文档')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /All tasks/ }))
    const links = await screen.findAllByRole('button', { name: 'Source message' })
    await user.click(links[0])
    expect(locate).toHaveBeenCalledWith('message-1', 12)

    await user.click(await screen.findByText('#1 碰撞检测'))

    expect((await screen.findAllByText('研发甲', { selector: 'dd' })).length).toBe(2)
    expect(screen.getByText('已补边界用例')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reject' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Show source message' })).toBeInTheDocument()
  })

  it('opens directly on a focused task number', async () => {
    stubApi(listHandler({ in_review: [task()] }))
    render(panel({ focusTaskNumber: 1 }))

    expect(await screen.findByText('已补边界用例')).toBeInTheDocument()
  })

  it('requires a reason before rejecting and shows the server error otherwise', async () => {
    const user = userEvent.setup()
    const fetchMock = stubApi((url, options = {}) => {
      if (/\/review$/.test(url) && options.method === 'POST') {
        return json({ code: 'review_reason_required', message: 'a reason is required when rejecting a task' }, 400)
      }
      return listHandler({ in_review: [task()] })(url)
    })
    render(panel({ focusTaskNumber: 1 }))
    await screen.findByText('已补边界用例')

    await user.click(screen.getByRole('button', { name: 'Reject' }))
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(screen.getByText('A reason is required when rejecting a task.')).toBeInTheDocument()

    await user.type(screen.getByPlaceholderText('Reason'), '缺少边界用例')
    await user.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('a reason is required when rejecting a task')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/channels\/channel-1\/tasks\/1\/review$/),
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ decision: 'reject', reason: '缺少边界用例' }) }),
    )
  })

  it('hides review actions from the submitter and from non-owners on human tasks', async () => {
    stubApi((url) => {
      if (/\/tasks\/3$/.test(url)) {
        return json({
          task: task({ taskNumber: 3, claimedById: reviewer.id, claimedByName: '验收人' }),
          events: [],
        })
      }
      if (/\/tasks\/4$/.test(url)) {
        return json({
          task: task({
            taskNumber: 4, createdById: 'user-owner', createdByType: 'user',
            claimedById: 'agent-2', claimedByName: '研发乙',
          }),
          events: [],
        })
      }
      return json({ tasks: [], stats: { total: 0, inReview: 0 } })
    })
    const { unmount } = render(panel({ focusTaskNumber: 3 }))
    expect(await screen.findByText('#3 碰撞检测')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    expect(screen.getByText('You submitted this task, so the channel owner or an admin has to review it.')).toBeInTheDocument()
    unmount()

    render(panel({ focusTaskNumber: 4 }))
    expect(await screen.findByText('#4 碰撞检测')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument()
    expect(screen.getByText('Only the creator, channel owner, or an admin can review this task.')).toBeInTheDocument()
  })

  it('renders the empty state and a retry action on failure', async () => {
    const user = userEvent.setup()
    let failing = true
    const fetchMock = stubApi((url) => {
      if (failing) return json({ code: 'server_error', message: '加载失败' }, 500)
      return listHandler({})(url)
    })
    render(panel())

    expect(await screen.findByText('加载失败')).toBeInTheDocument()
    expect(screen.queryByText('No tasks here yet')).not.toBeInTheDocument()

    failing = false
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('加载失败')).not.toBeInTheDocument())
    expect(screen.getByText('No tasks here yet')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
