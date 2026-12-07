// 接口层网络错误统一按码翻译，避免中文界面出现原生英文 "Failed to fetch"。
export function errorText(t, reason) {
  if (!reason) return ''
  if (reason.code === 'network_error') return t('Network request failed. Check your connection and retry.')
  return reason.message || t('Request failed. Please retry.')
}
