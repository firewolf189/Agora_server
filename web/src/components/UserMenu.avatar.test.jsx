import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import UserMenu from './UserMenu.jsx'
import { I18nProvider } from '../i18n.jsx'
import { api } from '../api.js'
import { AGENT_AVATAR_PRESETS, DEFAULT_AGENT_AVATAR_URL } from '../avatars.js'

vi.mock('../api.js', () => ({ api: vi.fn() }))

const baseUser = { id: 'u1', name: 'cc', displayName: '慈修', username: 'cc', role: 'member' }

function renderMenu(user = baseUser) {
  return render(
    <I18nProvider>
      <UserMenu user={user} onLogout={() => {}} onOpenSettings={() => {}} />
    </I18nProvider>,
  )
}

beforeEach(() => {
  localStorage.setItem('agora-language', 'en')
  api.mockReset()
})
afterEach(() => { cleanup(); localStorage.clear() })

// 顶部账号按钮：avatarUrl 存在时渲染 <img>，为空时回落首字母（不出现 img）。
it('shows the user avatar on the trigger when avatarUrl is set, initial otherwise', () => {
  const { unmount } = renderMenu({ ...baseUser, avatarUrl: DEFAULT_AGENT_AVATAR_URL })
  const trigger = screen.getByRole('button', { name: 'Account menu' })
  expect(trigger.querySelector('img')).toHaveAttribute('src', DEFAULT_AGENT_AVATAR_URL)
  unmount()

  renderMenu(baseUser)
  const emptyTrigger = screen.getByRole('button', { name: 'Account menu' })
  expect(emptyTrigger.querySelector('img')).toBeNull()
  // Avatar 组件在没有 src 时渲染首字母文本（慈 → 展示"慈"）。
  expect(emptyTrigger.querySelector('.user-menu-avatar').textContent).toBe('慈')
})

// 「我的头像」入口存在，且点开会露出 AvatarPicker 的 5 张预设 + 上传按钮。
it('opens an avatar editor with the shared presets when the menuitem is clicked', async () => {
  renderMenu({ ...baseUser, avatarUrl: AGENT_AVATAR_PRESETS[1] })
  fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'My avatar' }))
  const dialog = await screen.findByRole('dialog', { name: 'My avatar' })
  const picker = dialog.querySelector('[role="group"][aria-label="Avatar"]')
  // 默认槽（清空） + 5 张预设。
  const buttons = picker.querySelectorAll('button[aria-pressed]')
  expect(buttons).toHaveLength(AGENT_AVATAR_PRESETS.length + 1)
  // 当前头像对应的预设按钮 aria-pressed=true。
  const active = [...buttons].find((b) => b.getAttribute('aria-pressed') === 'true')
  expect(active.querySelector('img')).toHaveAttribute('src', AGENT_AVATAR_PRESETS[1])
})

// 选一个预设 → 保存 → PATCH /api/auth/avatar 发出，服务端返回的新 user 立即刷新顶部按钮。
it('persists the picked avatar via PATCH and refreshes the trigger without a remount', async () => {
  api.mockResolvedValue({ user: { ...baseUser, avatarUrl: AGENT_AVATAR_PRESETS[3] } })
  renderMenu(baseUser)
  fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'My avatar' }))
  const dialog = await screen.findByRole('dialog', { name: 'My avatar' })
  const picker = dialog.querySelector('[role="group"][aria-label="Avatar"]')
  const target = [...picker.querySelectorAll('button[aria-pressed]')]
    .find((b) => b.querySelector('img')?.getAttribute('src') === AGENT_AVATAR_PRESETS[3])
  fireEvent.click(target)
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith('/api/auth/avatar', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ avatarUrl: AGENT_AVATAR_PRESETS[3] }),
    }))
  })
  // 保存后 dialog 进入 done 态；触发按钮里的 img 立即出现（me 已刷新）。
  await screen.findByText('Avatar saved.')
  const trigger = screen.getByRole('button', { name: 'Account menu' })
  expect(trigger.querySelector('img')).toHaveAttribute('src', AGENT_AVATAR_PRESETS[3])
})

// 默认槽 → 提交 avatarUrl='' → 服务端返回 user.avatarUrl=null → 顶部按钮回落首字母。
it('clearing via the default slot sends empty string and falls back to the initial', async () => {
  api.mockResolvedValue({ user: { ...baseUser, avatarUrl: null } })
  renderMenu({ ...baseUser, avatarUrl: DEFAULT_AGENT_AVATAR_URL })
  fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'My avatar' }))
  const dialog = await screen.findByRole('dialog', { name: 'My avatar' })
  const clearButton = dialog.querySelector('.avatar-option-empty')
  expect(clearButton).toBeInTheDocument()
  fireEvent.click(clearButton)
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => {
    expect(api).toHaveBeenCalledWith('/api/auth/avatar', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ avatarUrl: '' }),
    }))
  })
  const trigger = screen.getByRole('button', { name: 'Account menu' })
  expect(trigger.querySelector('img')).toBeNull()
  expect(trigger.querySelector('.user-menu-avatar').textContent).toBe('慈')
})
