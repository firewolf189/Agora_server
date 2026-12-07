import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import MarkdownContent from './MarkdownContent.jsx'
import { safeMarkdownUrl } from '../markdown.js'

afterEach(cleanup)

describe('safe Markdown messages', () => {
  it('renders GFM, line breaks, Chinese, and plain-text mentions', () => {
    const { container } = render(<MarkdownContent content={'# 标题\n**粗体** *斜体* ~~删除~~\n- [x] 已完成\n- [ ] 待办\n> 引用 @首席 Coder\n`inline`\n\n| 名称 | 值 |\n| --- | --- |\n| 中文 | 1 |'} />)
    expect(screen.getByRole('heading', { name: '标题' })).toBeInTheDocument()
    expect(screen.getByText('粗体')).toHaveProperty('tagName', 'STRONG')
    expect(screen.getByText('斜体')).toHaveProperty('tagName', 'EM')
    expect(screen.getByText('删除')).toHaveProperty('tagName', 'DEL')
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByText(/引用 @首席 Coder/)).toBeInTheDocument()
    expect(container.querySelectorAll('br').length).toBeGreaterThan(0)
    expect(container.querySelector('code')).toHaveTextContent('inline')
  })

  it('drops raw HTML and turns dangerous links into inert text', () => {
    const { container } = render(<MarkdownContent content={'<img src=x onerror=alert(1)><script>window.pwned=true</script>HTML\n[JS](javascript:alert(1)) [Data](data:text/html,attack) [VB](vbscript:msgbox(1)) [Safe](https://example.com/a)'} />)
    expect(container.querySelector('img')).not.toBeInTheDocument()
    expect(container.querySelector('script')).not.toBeInTheDocument()
    expect(container.querySelector('a[href^="javascript:"]')).not.toBeInTheDocument()
    expect(screen.getByText('JS')).toHaveProperty('tagName', 'SPAN')
    expect(screen.getByText('Data')).toHaveProperty('tagName', 'SPAN')
    expect(screen.getByText('VB')).toHaveProperty('tagName', 'SPAN')
    expect(screen.getByRole('link', { name: 'Safe' })).toHaveAttribute('href', 'https://example.com/a')
    expect(screen.getByRole('link', { name: 'Safe' })).toHaveAttribute('rel', 'noreferrer noopener')
    expect(container.querySelector('[onerror]')).not.toBeInTheDocument()
  })

  it('accepts safe protocols and relative links while rejecting deceptive protocol casing', () => {
    expect(safeMarkdownUrl('https://example.com')).toBe('https://example.com')
    expect(safeMarkdownUrl('mailto:user@example.com')).toBe('mailto:user@example.com')
    expect(safeMarkdownUrl('/local/path')).toBe('/local/path')
    expect(safeMarkdownUrl('#section')).toBe('#section')
    expect(safeMarkdownUrl('JaVaScRiPt:alert(1)')).toBe('')
    expect(safeMarkdownUrl(' javascript:alert(1)')).toBe('')
    expect(safeMarkdownUrl('data:text/html,attack')).toBe('')
  })

  it('renders unclosed Markdown as text without throwing or changing mention text', () => {
    const { container } = render(<MarkdownContent content={'**未闭合 [链接](https://example.com\n中文 @Agent Name <b>原始 HTML</b>'} />)
    expect(screen.getByText(/未闭合/)).toBeInTheDocument()
    expect(screen.getByText(/中文 @Agent Name/)).toBeInTheDocument()
    expect(screen.getByText(/原始 HTML/)).toBeInTheDocument()
    expect(container).toHaveTextContent('**未闭合 [链接](')
    expect(screen.queryByRole('link', { name: '链接' })).not.toBeInTheDocument()
  })
})
