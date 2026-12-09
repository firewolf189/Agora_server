// 主题切换：warm（暖色橙，默认）/ dark（暗夜黑）/ blue（科技蓝，与 logo 同色系）。
// 通过 <html data-theme> 生效，index.css 按主题覆写 CSS 变量；偏好持久化本地。
export const THEMES = ['warm', 'dark', 'blue']
const STORAGE_KEY = 'agora-theme'

export function loadTheme() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    return THEMES.includes(saved) ? saved : 'warm'
  } catch {
    return 'warm'
  }
}

export function applyTheme(theme) {
  const next = THEMES.includes(theme) ? theme : 'warm'
  document.documentElement.dataset.theme = next
  try {
    localStorage.setItem(STORAGE_KEY, next)
  } catch { /* 存储不可用时仅本次会话生效 */ }
  return next
}