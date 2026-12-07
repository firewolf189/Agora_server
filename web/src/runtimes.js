export const OFFICIAL_RUNTIMES = ['builtin', 'kimi-sdk', 'codex', 'pi']

const labels = {
  builtin: 'Built-in Pi',
  'kimi-sdk': 'Kimi Code',
  codex: 'Codex',
  pi: 'Pi',
  cloudagent: 'Devix 云沙箱',
}

export function runtimeLabel(runtime) {
  return labels[runtime] || runtime || ''
}
