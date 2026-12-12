import { useEffect, useRef, useState } from 'react'
import Avatar from './Avatar.jsx'

// 带 logo 的自定义下拉：替代原生 <select>，让「创建/编辑 Agent」里的机器与运行时
// 选项在文本前展示对应品牌图标（原生 <option> 不支持嵌图）。键盘与ARIA 语义与
// 原生 select 对齐：combobox + listbox + aria-activedescendant，Home/End/方向键
// 可切换；Enter/空格 选中；Escape 关闭；Tab 关闭并让焦点自然走出去。
// onChange 之外还向触发按钮 dispatch 一个 change 事件，兼容新手引导按 change 推进。
export default function IconSelect({ id, label, value, options, placeholder, onChange, disabled, tour }) {
  const root = useRef(null)
  const trigger = useRef(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const expanded = open && !disabled && options.length > 0
  const selectedIndex = options.findIndex((option) => option.id === value)
  const index = Math.min(active, options.length - 1)
  const listId = `${id}-choices`
  const optionId = (i) => `${listId}-${i}`
  useEffect(() => {
    if (!expanded) return undefined
    function outside(event) {
      if (!root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [expanded])
  useEffect(() => {
    if (expanded) document.getElementById(`${listId}-${index}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [expanded, listId, index])

  function pick(i) {
    const next = options[i]?.id
    if (next !== undefined && next !== value) {
      onChange(next)
      // 保留新手引导使用的 change 事件，选定后才推进。
      trigger.current?.dispatchEvent(new Event('change', { bubbles: true }))
    }
    setOpen(false)
  }

  function keyDown(event) {
    const key = event.key
    if (expanded && (key === 'Escape' || key === 'Tab')) {
      if (key === 'Escape') { event.preventDefault(); event.stopPropagation() }
      setOpen(false)
    } else if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End') {
      event.preventDefault()
      if (key === 'Home') setActive(0)
      else if (key === 'End') setActive(options.length - 1)
      else if (!expanded) setActive(selectedIndex >= 0 ? selectedIndex : key === 'ArrowUp' ? options.length - 1 : 0)
      else setActive(Math.max(0, Math.min(options.length - 1, index + (key === 'ArrowDown' ? 1 : -1))))
      setOpen(true)
    } else if (expanded && (key === 'Enter' || key === ' ')) {
      event.preventDefault()
      pick(index)
    }
  }

  function optionContent(option) {
    return <>
      <Avatar as="span" className="machine-select-logo" src={option.logo} name={option.label} aria-hidden="true" />
      <span className="machine-select-name">{option.label}</span>
      {option.status && <span className="machine-select-status">{option.status}</span>}
    </>
  }
  return <div className="machine-select" ref={root}>
    <label id={`${id}-label`} htmlFor={id}>{label}</label>
    <button type="button" className="machine-select-trigger" id={id} ref={trigger} data-tour={tour}
      role="combobox" aria-labelledby={`${id}-label`} aria-controls={listId} aria-expanded={expanded}
      aria-activedescendant={expanded ? optionId(index) : undefined} aria-required="true"
      value={value} disabled={disabled || !options.length} onBlur={() => setOpen(false)} onKeyDown={keyDown}
      onClick={() => { setActive(Math.max(0, selectedIndex)); setOpen(!expanded) }}>
      {options[selectedIndex] ? optionContent(options[selectedIndex]) : placeholder}
      <span className="machine-select-chevron" aria-hidden="true" />
    </button>
    <ul id={listId} role="listbox" aria-labelledby={`${id}-label`} className="machine-select-options" hidden={!expanded}>
      {expanded && options.map((option, i) => <li key={option.id} id={optionId(i)} role="option" aria-selected={i === selectedIndex}
        data-active={i === index} onMouseMove={() => setActive(i)} onPointerDown={(event) => event.preventDefault()} onClick={() => pick(i)}>
        {optionContent(option)}
      </li>)}
    </ul>
  </div>
}
