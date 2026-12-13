// 与服务端 src/avatars.js 白名单保持一致（web/public/avatars/ 静态资源，
// vite base='/app/'，dev 与产物同前缀）。
export const DEFAULT_AGENT_AVATAR_URL = '/app/avatars/agora_logo2.png'

// 运行时品牌头像：与「创建/编辑 Agent」下拉同一套 runtime svg，
// 同时开放给 Agent 与群聊头像备选（与服务端 RUNTIME_AVATAR_PRESETS 一致）。
export const RUNTIME_AVATAR_PRESETS = [
  '/app/avatars/antigravity.svg',
  '/app/avatars/builtin.svg',
  '/app/avatars/claude.svg',
  '/app/avatars/copilot.svg',
  '/app/avatars/cursor.svg',
  '/app/avatars/gemini.svg',
  '/app/avatars/grok.svg',
  '/app/avatars/kimi.svg',
  '/app/avatars/opencode.svg',
  '/app/avatars/pi.svg',
  '/app/avatars/qoder.svg',
]

export const AGENT_AVATAR_PRESETS = [
  DEFAULT_AGENT_AVATAR_URL,
  '/app/avatars/avada_b1.png',
  '/app/avatars/avada_b2.png',
  '/app/avatars/avada_b3.png',
  '/app/avatars/avada_g1.png',
  ...RUNTIME_AVATAR_PRESETS,
]

// 显示层兜底：存量 Agent 未设置头像时统一显示默认 logo（不回填 DB）；
// 人类成员没有头像时，由 Avatar 组件回落首字母。
export function agentAvatarSrc(member) {
  return member?.avatarUrl || DEFAULT_AGENT_AVATAR_URL
}

// 频道专属预设：群头像 avada_qun 系列 + runtime 品牌 svg；logo 由「默认」空槽代表（未设置兜底 logo）。
export const CHANNEL_AVATAR_PRESETS = [
  '/app/avatars/avada_qun1.png',
  '/app/avatars/avada_qun2.png',
  '/app/avatars/avada_qun3.png',
  '/app/avatars/avada_qun4.png',
  ...RUNTIME_AVATAR_PRESETS,
]

// 频道头像：未设置时显示层兜底默认 logo（与 Agent 同口径，不回填 DB）；
// #ALL 为系统只读频道不可改头像，始终展示默认 logo。
export function channelAvatarSrc(channel) {
  return channel?.avatarUrl || DEFAULT_AGENT_AVATAR_URL
}

// 机器默认头像：Devix 云沙箱（isCloud）与 FAM 托管平台（serverManaged 且非
// Devix）各用平台 logo，其余机器（含本地）回落默认 logo2。纯显示层映射，不写 DB。
export const DEVIX_MACHINE_AVATAR_URL = '/app/avatars/devix.png'
export const FAM_MACHINE_AVATAR_URL = '/app/avatars/fam.png'

export function machineAvatarSrc(machine) {
  if (machine?.isCloud) return DEVIX_MACHINE_AVATAR_URL
  if (machine?.serverManaged) return FAM_MACHINE_AVATAR_URL
  return DEFAULT_AGENT_AVATAR_URL
}

// 运行时品牌 logo：给「创建/编辑 Agent」下拉里每个 runtime 前置一枚 12-18px 图标。
// 与后端 runtimeLabel 集合对齐；未列出的 runtime 返回 null，由调用方决定是否回退。
const runtimeAvatars = {
  cloudagent: DEVIX_MACHINE_AVATAR_URL,
  fam: FAM_MACHINE_AVATAR_URL,
  codex: '/app/avatars/codex.svg',
  claude: '/app/avatars/claude.svg',
  'claude-code': '/app/avatars/claude.svg',
  gemini: '/app/avatars/gemini.svg',
  cursor: '/app/avatars/cursor.svg',
  pi: '/app/avatars/pi.svg',
  opencode: '/app/avatars/opencode.svg',
  kimi: '/app/avatars/kimi.svg',
  'kimi-sdk': '/app/avatars/kimi.svg',
  builtin: '/app/avatars/builtin.svg',
  grok: '/app/avatars/grok.svg',
  antigravity: '/app/avatars/antigravity.svg',
  copilot: '/app/avatars/copilot.svg',
  qoder: '/app/avatars/qoder.svg',
}

export function runtimeAvatarSrc(runtime) {
  return Object.hasOwn(runtimeAvatars, runtime) ? runtimeAvatars[runtime] : null
}