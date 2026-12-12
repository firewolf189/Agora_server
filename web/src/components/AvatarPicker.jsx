import { useRef, useState } from 'react'
import { AGENT_AVATAR_PRESETS } from '../avatars.js'
import { uploadAvatarFile } from '../avatarUpload.js'
import { useI18n } from '../i18n.jsx'

// 头像选择器：预设 + 上传（canvas 归一化后 POST /api/avatars）。
// presets 可换预设组（频道用群头像系列）；allowEmpty 供频道使用：
// 空值=保持默认，emptySrc 提供时默认槽显示该图（logo）而非字形。
export default function AvatarPicker({ value, onChange, allowEmpty = false, emptyLabel = '#', presets = AGENT_AVATAR_PRESETS, emptySrc = '' }) {
  const { t } = useI18n()
  const inputRef = useRef(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const uploaded = value && !presets.includes(value) && value !== emptySrc ? value : null

  async function pick(event) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || busy) return
    setBusy(true)
    setError('')
    try {
      onChange(await uploadAvatarFile(file))
    } catch (reason) {
      setError(['unsupported_type', 'too_large', 'decode_failed', 'encode_failed'].includes(reason.code)
        ? t(reason.message)
        : reason.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="avatar-picker-wrap">
      <div className="avatar-picker" role="group" aria-label={t('Avatar')}>
        {allowEmpty && (
          <button type="button" className="avatar-option avatar-option-empty" aria-pressed={!value || value === emptySrc}
            title={t('Default avatar')} onClick={() => onChange('')}>
            {emptySrc ? <img src={emptySrc} alt="" /> : <span className="avatar-option-glyph">{emptyLabel}</span>}
          </button>
        )}
        {presets.map((url) => (
          <button key={url} type="button" className="avatar-option" aria-pressed={value === url}
            onClick={() => onChange(url)}>
            <img src={url} alt="" />
          </button>
        ))}
        {uploaded && (
          <button type="button" className="avatar-option" aria-pressed="true" onClick={() => onChange(uploaded)}>
            <img src={uploaded} alt="" />
          </button>
        )}
        <button type="button" className="avatar-option avatar-upload" disabled={busy}
          aria-label={t('Upload avatar')} title={t('Upload avatar')}
          onClick={() => inputRef.current?.click()}>
          <span className="avatar-option-glyph">{busy ? '…' : '+'}</span>
        </button>
        <input ref={inputRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={pick} />
      </div>
      {error && <div className="form-error" role="alert">{error}</div>}
    </div>
  )
}