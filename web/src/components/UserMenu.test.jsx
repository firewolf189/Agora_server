import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import UserMenu from './UserMenu.jsx'
import { I18nProvider } from '../i18n.jsx'

vi.mock('../api.js', () => ({ api: vi.fn() }))

const user = { id: 'u1', name: 'cc', displayName: '慈修', role: 'admin', username: 'cc' }

function renderMenu() {
  return render(
    <I18nProvider>
      <UserMenu user={user} onLogout={() => {}} onOpenSettings={() => {}} />
    </I18nProvider>,
  )
}

beforeEach(() => localStorage.clear())
afterEach(cleanup)

it('offers a language submenu inside the account menu and switches to English', () => {
  renderMenu()
  fireEvent.click(screen.getByRole('button', { name: '账号菜单' }))
  const item = screen.getByRole('menuitem', { name: '语言' })
  expect(item).toHaveClass('user-menu-language')
  expect(item).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(item)
  const sub = screen.getByRole('menu', { name: '语言' })
  expect(within(sub).getByRole('menuitemradio', { name: '简体中文' })).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(within(sub).getByRole('menuitemradio', { name: 'English' }))
  expect(localStorage.getItem('agora-language')).toBe('en')
  // 选中后整个账号菜单收起
  expect(screen.queryByRole('menu', { name: '账号菜单' })).not.toBeInTheDocument()
})

it('marks English as current and switches back to Simplified Chinese', () => {
  localStorage.setItem('agora-language', 'en')
  renderMenu()
  fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Language' }))
  const sub = screen.getByRole('menu', { name: 'Language' })
  expect(within(sub).getByRole('menuitemradio', { name: 'English' })).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(within(sub).getByRole('menuitemradio', { name: 'Simplified Chinese' }))
  expect(localStorage.getItem('agora-language')).toBe('zh-CN')
})