import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import InviteDialog from './InviteDialog.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'
import { copyText } from '../clipboard.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))
vi.mock('../clipboard.js', () => ({ copyText: vi.fn() }))

const CHANNEL = { id: 'ch-1', name: '协作群', kind: 'public' }
const INVITE = {
  id: 'inv-1',
  note: '拉新同学',
  state: 'active',
  usedCount: 1,
  maxUses: null,
  expiresAt: '2026-12-14T00:00:00.000Z',
}

function renderDialog() {
  return render(
    <I18nProvider>
      <InviteDialog channel={CHANNEL} onClose={() => {}} />
    </I18nProvider>,
  )
}

describe('InviteDialog', () => {
  beforeEach(() => {
    api.mockReset()
    copyText.mockReset()
    copyText.mockResolvedValue(true)
  })
  afterEach(() => {
    cleanup()
  })

  it('lists existing invites with state and usage', async () => {
    api.mockResolvedValue({ invites: [INVITE] })
    renderDialog()
    expect(await screen.findByText('有效')).toBeInTheDocument()
    expect(screen.getByText('拉新同学')).toBeInTheDocument()
    expect(screen.getByText(/已用 1 \/ 不限/)).toBeInTheDocument()
    expect(api.mock.calls[0][0]).toBe('/api/channels/ch-1/invites')
  })

  it('creates an invite, shows the link once and copies it', async () => {
    api.mockImplementation((path, options = {}) => {
      if (options.method === 'POST') {
        return Promise.resolve({
          invite: { ...INVITE, id: 'inv-2', note: null, usedCount: 0 },
          url: 'https://ai-town.cn/app/join/tok-2?utm_source=invite',
        })
      }
      return Promise.resolve({ invites: [INVITE] })
    })
    renderDialog()
    await screen.findByText('拉新同学')
    fireEvent.change(screen.getByLabelText('备注（可选）'), { target: { value: '新人' } })
    fireEvent.click(screen.getByText('生成邀请链接'))
    expect(await screen.findByText('新邀请链接')).toBeInTheDocument()
    const link = screen.getByLabelText('邀请链接')
    expect(link.value).toBe('https://ai-town.cn/app/join/tok-2?utm_source=invite')
    fireEvent.click(screen.getByText('复制'))
    await waitFor(() => expect(copyText).toHaveBeenCalledWith('https://ai-town.cn/app/join/tok-2?utm_source=invite'))
    expect(await screen.findByText('邀请链接已复制。')).toBeInTheDocument()
    const postCall = api.mock.calls.find(([, options]) => options?.method === 'POST')
    expect(JSON.parse(postCall[1].body)).toMatchObject({ note: '新人', expiresInDays: 7, oneTime: false })
  })

  it('revokes an active invite through the API', async () => {
    api.mockImplementation((path, options = {}) => {
      if (options.method === 'DELETE') return Promise.resolve({ ok: true })
      return Promise.resolve({ invites: [INVITE] })
    })
    renderDialog()
    await screen.findByText('拉新同学')
    fireEvent.click(screen.getByText('撤销'))
    await waitFor(() => expect(api).toHaveBeenCalledWith(
      '/api/channels/ch-1/invites/inv-1', { method: 'DELETE' },
    ))
    await waitFor(() => expect(api.mock.calls.filter(([, options]) => !options?.method).length).toBe(2))
  })

  it('renders the 1-day option without a plural suffix', async () => {
    api.mockResolvedValue({ invites: [] })
    renderDialog()
    await screen.findByText('还没有邀请。')
    const options = Array.from(screen.getByLabelText('有效期').options).map((option) => option.textContent)
    expect(options[0]).toBe('1 天')
    expect(options.join('')).not.toMatch(/days/)
  })

  it('localizes network failures instead of leaking "Failed to fetch"', async () => {
    api.mockImplementation((path, options = {}) => {
      if (options.method === 'POST') {
        return Promise.reject(Object.assign(
          new Error('Network request failed. Check your connection and retry.'),
          { code: 'network_error' },
        ))
      }
      return Promise.resolve({ invites: [] })
    })
    renderDialog()
    await screen.findByText('还没有邀请。')
    fireEvent.click(screen.getByText('生成邀请链接'))
    expect(await screen.findByText('网络异常，请检查网络后重试。')).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
  })

  it('shows a rate-limit hint when creating too many invites', async () => {
    api.mockImplementation((path, options = {}) => {
      if (options.method === 'POST') {
        return Promise.reject(Object.assign(new Error('rate_limited'), { code: 'rate_limited' }))
      }
      return Promise.resolve({ invites: [] })
    })
    renderDialog()
    await screen.findByText('还没有邀请。')
    fireEvent.click(screen.getByText('生成邀请链接'))
    expect(await screen.findByText('本小时创建的邀请过多，请稍后再试。')).toBeInTheDocument()
  })

  it('hides revoked/expired/exhausted invites and re-copies the active link', async () => {
    const active = { ...INVITE, url: 'https://ai-town.cn/app/join/tok-1?utm_source=invite' }
    api.mockResolvedValue({
      invites: [
        active,
        { ...INVITE, id: 'inv-r', note: '撤销的', state: 'revoked' },
        { ...INVITE, id: 'inv-e', note: '过期的', state: 'expired' },
        { ...INVITE, id: 'inv-u', note: '用完的', state: 'exhausted' },
      ],
    })
    renderDialog()
    await screen.findByText('拉新同学')
    expect(screen.queryByText('撤销的')).toBeNull()
    expect(screen.queryByText('过期的')).toBeNull()
    expect(screen.queryByText('用完的')).toBeNull()
    expect(screen.queryByText('已撤销')).toBeNull()
    fireEvent.click(screen.getByText('复制链接'))
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(active.url))
    expect(await screen.findByText('邀请链接已复制。')).toBeInTheDocument()
  })

  it('legacy invite without stored url resets behind a confirmation and copies the new link', async () => {
    const newUrl = 'https://ai-town.cn/app/join/tok-reset?utm_source=invite'
    let resetDone = false
    api.mockImplementation((path, options = {}) => {
      if (options.method === 'POST' && path.endsWith('/reset-token')) {
        resetDone = true
        return Promise.resolve({ invite: { ...INVITE, url: newUrl }, url: newUrl })
      }
      return Promise.resolve({ invites: [resetDone ? { ...INVITE, url: newUrl } : INVITE] })
    })
    renderDialog()
    await screen.findByText('拉新同学')
    expect(screen.queryByText('复制链接')).toBeNull()
    fireEvent.click(screen.getByText('重置链接'))
    expect(await screen.findByText('重置后旧链接将立即失效，确认重置？')).toBeInTheDocument()
    // 取消不发起请求。
    fireEvent.click(screen.getByText('取消'))
    await waitFor(() => expect(screen.queryByText('重置后旧链接将立即失效，确认重置？')).toBeNull())
    expect(api.mock.calls.some(([path]) => path.endsWith('/reset-token'))).toBe(false)
    fireEvent.click(screen.getByText('重置链接'))
    fireEvent.click(await screen.findByText('确认重置'))
    await waitFor(() => expect(api).toHaveBeenCalledWith(
      '/api/channels/ch-1/invites/inv-1/reset-token', { method: 'POST' },
    ))
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(newUrl))
    expect(await screen.findByText('复制链接')).toBeInTheDocument()
  })
})
