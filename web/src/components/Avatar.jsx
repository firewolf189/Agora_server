import { useState } from 'react'

// 统一头像：有图显图，无图或加载失败回落首字母（fallback 可自定义）。
// as 指定容器元素（div/span/button），className 沿用既有头像样式；
// 图片统一走 .avatar-image（填满容器、随容器圆角）。
export default function Avatar({ src, name, fallback, className = 'avatar', as: Tag = 'div', ...rest }) {
  const [failed, setFailed] = useState(false)
  const [lastSrc, setLastSrc] = useState(src)
  // src 变化时在 render 期同步重置失败标记，避免 effect 内 setState。
  if (src !== lastSrc) {
    setLastSrc(src)
    setFailed(false)
  }
  const letter = fallback ?? (name || '?').slice(0, 1).toUpperCase()
  const showImage = Boolean(src) && !failed
  return (
    <Tag className={showImage ? `${className} has-image` : className} {...rest}>
      {showImage
        ? <img className="avatar-image" src={src} alt="" onError={() => setFailed(true)} />
        : letter}
    </Tag>
  )
}