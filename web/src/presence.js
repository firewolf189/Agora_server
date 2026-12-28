export function agentDisplayName(agent) {
  return agent?.displayName || agent?.name || ''
}

// undefined 表示尚未收到快照；null 表示已经收到快照，但没有在线会话。
export function activityAgentFor(boardAgents, id) {
  return boardAgents == null ? undefined : boardAgents.find((item) => item.id === id) ?? null
}

export function activityPresence(boardAgent) {
  if (boardAgent === undefined) return { tone: 'unknown', label: 'Unknown state' }
  if (!boardAgent?.running) return { tone: 'offline', label: 'Disconnected' }
  if (boardAgent.working) return { tone: 'working', label: 'Working' }
  return { tone: 'idle', label: 'Idle' }
}

// 连接态口径（2026-12-26 按聊天页需求修正）：
// - working（绿）：lifecycleState=running —— 进程在跑，工作中
// - connecting（黄）：starting/stopping —— 启动/停止过渡
// - idle（灰）：stopped 且无故障 —— 在线待命。pi 按需 agent 没有任务时
//   就是 stopped，这是正常空闲态，不是掉线（此前显示 Offline 会误判）。
// - offline（红）：machine_offline / start_failed / stop_failed / 未启动 —— 真掉线或故障。
// - held（橙）：stop_failed 保留原语义（不再自动重启，需要人工处理）。
// offline 布尔供「在线数」统计等场景复用：idle 算在线，offline 不算。
export function agentPresence(agent) {
  const lifecycle = agent?.lifecycleState
  if (lifecycle === 'starting') return { tone: 'connecting', label: 'Starting…', offline: false }
  if (lifecycle === 'stopping') return { tone: 'connecting', label: 'Stopping…', offline: false }
  // 机器离线是连接问题，不是 agent 启动失败：中性离线徽章，不渲染成红色失败。
  if (lifecycle === 'machine_offline') return { tone: 'offline', label: 'Machine offline', offline: true }
  if (lifecycle === 'start_failed') return { tone: 'offline', label: 'Start failed', offline: true }
  if (lifecycle === 'stop_failed') return { tone: 'held', label: 'Stop failed', offline: true }
  if (lifecycle === 'stopped') return { tone: 'idle', label: 'Idle', offline: false }
  if (lifecycle === 'running') return { tone: 'working', label: 'Working', offline: false }
  const running = agent?.status === 'active' || agent?.started
  if (!running) return { tone: 'offline', label: 'Offline', offline: true }
  return { tone: 'working', label: 'Working', offline: false }
}