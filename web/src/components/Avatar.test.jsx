import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import Avatar from './Avatar.jsx'

afterEach(cleanup)

it('shows the image when src is provided and falls back to the initial on load error', () => {
  const { container } = render(<Avatar src="/app/avatars/avada_b1.png" name="reviewer" />)
  const img = container.querySelector('img.avatar-image')
  expect(img).toHaveAttribute('src', '/app/avatars/avada_b1.png')
  fireEvent.error(img)
  expect(container.querySelector('img')).not.toBeInTheDocument()
  expect(container.querySelector('.avatar')).toHaveTextContent('R')
})

it('renders the initial letter without src and honors a custom fallback', () => {
  const { container } = render(<Avatar name="慈修" />)
  expect(container.querySelector('.avatar')).toHaveTextContent('慈')
  cleanup()
  const { container: second } = render(<Avatar name="Review Agent" fallback="RA" />)
  expect(second.querySelector('.avatar')).toHaveTextContent('RA')
})

it('supports button containers and resets the failed state when src changes', () => {
  const onClick = vi.fn()
  const { container, rerender } = render(
    <Avatar as="button" type="button" className="avatar avatar-link" src="/a.png" name="coder" onClick={onClick} />,
  )
  const button = screen.getByRole('button')
  expect(button).toHaveClass('avatar-link')
  fireEvent.click(button)
  expect(onClick).toHaveBeenCalledTimes(1)
  fireEvent.error(container.querySelector('img.avatar-image'))
  expect(button).toHaveTextContent('C')
  rerender(
    <Avatar as="button" type="button" className="avatar avatar-link" src="/b.png" name="coder" onClick={onClick} />,
  )
  expect(container.querySelector('img.avatar-image')).toHaveAttribute('src', '/b.png')
})