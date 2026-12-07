// SSE heartbeat watchdog：服务端 /api/events 与 activity-board 流每 15s 发
// heartbeat。半开（僵尸）连接不再投递任何事件，而浏览器对 SSE socket 只读
// 不写、永远收不到 RST，EventSource 会永久保持 "open" 并占住同源连接池槽位
// （HTTP/1.1 上限 6 条），最终整页新请求排队卡死。45s 无任何事件（含
// heartbeat）即判定僵尸：主动 close 并经 onDead 通知调用方重建连接。
export function watchSSE(source, onDead, ms = 45_000) {
  let last = Date.now()
  const bump = () => { last = Date.now() }
  const origAdd = source.addEventListener.bind(source)
  // 包装业务 listener：任何事件到达都刷新存活时间戳。
  source.addEventListener = (type, listener, opts) => {
    origAdd(type, (event) => { bump(); listener(event) }, opts)
  }
  origAdd("open", bump)
  origAdd("heartbeat", bump)
  const timer = setInterval(() => {
    if (Date.now() - last <= ms) return
    clearInterval(timer)
    source.close()
    onDead()
  }, 5_000)
  return () => { clearInterval(timer); source.close() }
}