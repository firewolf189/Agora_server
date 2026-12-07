import { useRef } from 'react'

// 通用面板宽度拖拽手柄。
// - Pointer Events + setPointerCapture：鼠标/触摸通用，拖出手柄也不丢事件；
// - invert=true 用于右侧面板（手柄向左拖 = 面板变宽）；
// - 双击恢复默认宽度；方向键 ±16px 微调（无障碍 separator 语义）；
// - 拖动期间给 body 挂 resizing-panel：全局 col-resize 光标并禁止文本选中。
export default function ResizeHandle({ label, width, min, max, defaultWidth, invert = false, onChange }) {
  const drag = useRef(null)

  function clamp(value) {
    return Math.max(min, Math.min(max, Math.round(value)))
  }

  function pointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    drag.current = { startX: event.clientX, startWidth: width }
    document.body.classList.add('resizing-panel')
  }

  function pointerMove(event) {
    if (!drag.current) return
    const delta = event.clientX - drag.current.startX
    onChange(clamp(drag.current.startWidth + (invert ? -delta : delta)))
  }

  function pointerUp(event) {
    if (!drag.current) return
    drag.current = null
    document.body.classList.remove('resizing-panel')
    event.currentTarget.releasePointerCapture?.(event.pointerId)
  }

  function keyDown(event) {
    const step = 16
    if (event.key === 'ArrowLeft') {
      onChange(clamp(width + (invert ? step : -step)))
      event.preventDefault()
    } else if (event.key === 'ArrowRight') {
      onChange(clamp(width + (invert ? -step : step)))
      event.preventDefault()
    } else if (event.key === 'Home') {
      onChange(min)
      event.preventDefault()
    } else if (event.key === 'End') {
      onChange(max)
      event.preventDefault()
    }
  }

  return (
    <div
      className={`resize-handle ${invert ? 'resize-handle-right' : 'resize-handle-left'}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={label}
      onPointerDown={pointerDown}
      onPointerMove={pointerMove}
      onPointerUp={pointerUp}
      onPointerCancel={pointerUp}
      onDoubleClick={() => onChange(defaultWidth)}
      onKeyDown={keyDown}
    />
  )
}