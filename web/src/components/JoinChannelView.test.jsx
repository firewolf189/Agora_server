import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import JoinChannelView from './JoinChannelView.jsx'
import { readJoinToken } from '../joinToken.js'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))

const PREVIEW = {
  channel: { id: 'ch-1', name: '协作群', description: '一起干活' },
  inviterName: '小明',
  expiresAt: '2026-12-14T00:00:00.000Z',
  oneTime: false,
  alreadyMember: false,
}

function renderView(onDone = () => {}) {
  return render(
    <I18nProvider>
      <JoinChannelView token="tok-123" onDone={onDone} />
    </I18nProvider>,
  )
}

describe('readJoinToken', () => {
  it('extracts the token from the join path only', () => {
    expect(readJoinToken('/app/join/abc-123_X')).toBe('abc-123_X')
    expect(readJoinToken('/app/join/abc-123_X/')).toBe('abc-123_X')
    expect(readJoinToken('/app/')).toBe('')
    expect(readJoinToken('/app/join/')).toBe('')
  })
})

describe('JoinChannelView', () => {
  beforeEach(() => {
    api.mockReset()
  })
  afterEach(() => {
    cleanup()
  })

  it('shows the preview card and joins the channel', async () => {
    const onDone = vi.fn()
    api.mockImplementation((path, options = {}) => {
      if (path.endsWith('/accept')) {
        expect(options.method).toBe('POST')
        return Promise.resolve({ ok: true, joined: true, channelId: 'ch-1', channelName: '协作群' })
      }
      return Promise.resolve(PREVIEW)
    })
    renderView(onDone)
    expect(await screen.findByText('加入 #协作群')).toBeInTheDocument()
    expect(screen.getByText('@小明')).toBeInTheDocument()
    expect(screen.getByText('加入后你将看到该频道此前的全部消息。')).toBeInTheDocument()
    fireEvent.click(screen.getByText('加入频道'))
    expect(await screen.findByText('已加入 #协作群')).toBeInTheDocument()
    fireEvent.click(screen.getByText('进入工作台'))
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it('renders explicit messages for expired, revoked and exhausted invites', async () => {
    const cases = [
      ['invite_expired', '邀请链接已过期。'],
      ['invite_revoked', '邀请链接已被撤销。'],
      ['invite_exhausted', '邀请链接已用完。'],
    ]
    for (const [code, message] of cases) {
      api.mockImplementation(() => Promise.reject(Object.assign(new Error(code), { code })))
      renderView()
      expect(await screen.findByText(message)).toBeInTheDocument()
      expect(screen.getByText('返回工作台')).toBeInTheDocument()
      cleanup()
    }
  })

  it('marks existing members without an accept call', async () => {
    api.mockResolvedValue({ ...PREVIEW, alreadyMember: true })
    renderView()
    expect(await screen.findByText('你已经是该频道成员')).toBeInTheDocument()
    expect(api).toHaveBeenCalledTimes(1)
  })
})
