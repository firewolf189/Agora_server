import { useState } from 'react'

// One collapsible sidebar section shared by channels, direct messages and
// machines: count sits next to the title, a rotating chevron on the right
// toggles the body (choice remembered), and an optional "+" action button
// stays visible even while the section is collapsed.
export default function SidebarSection({ title, count, storageKey, bodyId, className = '', action, children }) {
  const [expanded, setExpanded] = useState(() => localStorage.getItem(storageKey) === '1')

  function toggle() {
    setExpanded((current) => {
      const next = !current
      localStorage.setItem(storageKey, next ? '1' : '0')
      return next
    })
  }

  return (
    <section className={`sidebar-section ${className}`.trim()}>
      <div className="sidebar-heading-row">
        <button className="sidebar-heading sidebar-toggle" type="button" onClick={toggle}
          aria-expanded={expanded} aria-controls={bodyId}>
          <span>{title} <b>{count}</b></span>
        </button>
        {action && (
          <button type="button" className="sidebar-add" onClick={action.onClick}
            aria-label={action.label} title={action.label}>+</button>
        )}
        <button type="button" className="sidebar-chevron-btn" onClick={toggle}
          aria-expanded={expanded} aria-controls={bodyId} aria-label={`${title} toggle`}>
          <span className={`sidebar-chevron ${expanded ? 'expanded' : ''}`} aria-hidden="true">›</span>
        </button>
      </div>
      <div className="sidebar-section-body" id={bodyId} hidden={!expanded}>
        {children}
      </div>
    </section>
  )
}