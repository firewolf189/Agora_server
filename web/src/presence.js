export function agentDisplayName(agent) {
  return agent?.displayName || agent?.name || ''
}

// 只回答连接态：生命周期 + 进程是否存活。工作态（working/holding/待回执）统一
// 由活动看板（activity board）判定并经 activitySubtitle 展示；这里不再从最后
// 一帧活动推断 Thinking——陈旧帧没有时效窗口，会把早已结束的回合永远显示成
// “正在思考”，与顶部条的 180s 新鲜度口径冲突。
export function agentPresence(agent) {
  const lifecycle = agent?.lifecycleState
  if (lifecycle === 'starting') return { tone: 'connecting', label: 'Starting…' }
  if (lifecycle === 'stopping') return { tone: 'connecting', label: 'Stopping…' }
  // 机器离线是连接问题，不是 agent 启动失败：中性离线徽章，不渲染成红色失败。
  if (lifecycle === 'machine_offline') return { tone: 'offline', label: 'Machine offline' }
  if (lifecycle === 'start_failed') return { tone: 'offline', label: 'Start failed' }
  if (lifecycle === 'stop_failed') return { tone: 'held', label: 'Stop failed' }
  if (lifecycle === 'stopped') return { tone: 'offline', label: 'Stopped' }
  const running = agent?.status === 'active' || agent?.started
  if (!running) return { tone: 'offline', label: 'Offline' }
  return { tone: 'active', label: 'Online' }
}
