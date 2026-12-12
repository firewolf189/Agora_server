// B 机的资源入口只列可管理的机器；已有云 Agent 仍可在会话与 Agent 页使用。
export function isHostedMachine(machine) {
  return Boolean(machine?.isCloud || machine?.serverManaged || ['devix-cloud', 'fam-cloud'].includes(machine?.name))
}

export function machineLabel(machine, t = (value) => value) {
  if (machine.status === 'waiting_attach') return t('Waiting for attach')
  if (machine.status === 'connecting') return t('Daemon connecting')
  return machine.online ? t('Online') : t('Offline')
}

// 虚拟云机器（Devix/FAM）的 display_name 由服务端写死，不随界面语言切换。
// 这里按机器稳定标识在前端翻译，保证中英一致；其它机器沿用存储的展示名。
export function machineDisplayName(machine, t = (value) => value) {
  if (!machine) return ''
  if (machine.name === 'devix-cloud') return t('Devix Cloud Agent')
  if (machine.name === 'fam-cloud') return t('FAM Cloud Agent')
  return machine.displayName || machine.name || ''
}

// 版本比较（1.0.18-agora.2 形）：按 . 与 - 分段，数字段比大小，
// 字符串段比字典序；缺失段视为 0。candidate 严格更新才返回 true。
export function versionNewer(candidate, current) {
  if (!candidate || !current) return false
  const a = String(candidate).split(/[.-]/)
  const b = String(current).split(/[.-]/)
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i] ?? '0'
    const y = b[i] ?? '0'
    if (x === y) continue
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) > Number(y)
    return x > y
  }
  return false
}

// 升级状态：available=发布源有更新版本（红色升级提醒）；latest=已是最新（正向徽标）。
// 云机器无 daemon 升级概念，一律 false。available 不要求在线——离线机器也应看到
// 「有新版本」提醒，只是真正下发升级需在线。
export function upgradeState(machine) {
  if (!machine || machine.isCloud) return { available: false, latest: false }
  const available = versionNewer(machine.latestVersion, machine.daemonVersion)
  const latest = Boolean(machine.daemonVersion && machine.latestVersion) && !available
  return { available, latest }
}

// 升级步骤清单：固定有序六步，由服务端快照的当前 stage 推导，之前的步骤视为已完成。
// 客户端 K 协调器逐阶段上报 checking/downloading/verifying/staging/handing-over；
// restarting 由服务端在 handing-over 后的正常自重启断连时推导。
export const UPGRADE_STEPS = [
  { key: 'requested', label: 'Upgrade request sent' },
  { key: 'downloading', label: 'Downloading update' },
  { key: 'verifying', label: 'Verifying integrity' },
  { key: 'staging', label: 'Staging new version' },
  { key: 'handing-over', label: 'Switching and restarting' },
  { key: 'restarting', label: 'Waiting for new version to report' },
]

const STAGE_STEP_INDEX = {
  requested: 0, checking: 0, downloading: 1, verifying: 2, staging: 3, 'handing-over': 4, restarting: 5,
}

export function upgradeStepIndex(state) {
  return STAGE_STEP_INDEX[state?.stage] ?? 0
}

// 失败步定位：优先按错误码归因，其余落在最后活跃阶段。
export function upgradeFailedStepIndex(state) {
  const error = String(state?.error || '')
  if (/DOWNLOAD_FAILED|download timed out|download stalled|fetch failed|K_SOURCE_UNAVAILABLE/i.test(error)) return 1
  if (/SHA256_MISMATCH|SIZE_MISMATCH/i.test(error)) return 2
  return upgradeStepIndex(state)
}

export function machineRows(agents, computers = []) {
  const rows = new Map(computers.map((computer) => [computer.id, {
    ...computer,
    agents: [],
    online: computer.online ?? computer.status === 'online',
  }]))
  for (const agent of agents) {
    const id = agent.computerId || 'local'
    if (!rows.has(id)) {
      rows.set(id, {
        id,
        name: agent.computerName || 'Local computer',
        agents: [],
        online: false,
      })
    }
    rows.get(id).agents.push(agent)
    rows.get(id).online ||= agent.started || agent.status === 'active'
  }
  return [...rows.values()]
}
