import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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

it('offers a language switch inside the account menu and toggles zh-CN ↔ en', () => {
  renderMenu()
  fireEvent.click(screen.getByRole('button', { name: '账号菜单' }))
  const item = screen.getByRole('menuitem', { name: '切换为 English' })
  expect(item).toHaveClass('user-menu-language')
  fireEvent.click(item)
  expect(localStorage.getItem('agora-language')).toBe('en')
})

it('shows the reverse switch when the current language is English', () => {
  localStorage.setItem('agora-language', 'en')
  renderMenu()
  fireEvent.click(screen.getByRole('button', { name: 'Account menu' }))
  const item = screen.getByRole('menuitem', { name: 'Switch to Simplified Chinese' })
  fireEvent.click(item)
  expect(localStorage.getItem('agora-language')).toBe('zh-CN')
})