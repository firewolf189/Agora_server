import { json } from "./http.js";

// 操作监控端点（仅 admin）：透出进行中的 start/stop 操作与各机器 daemon 上报的
// 权威运行集，用于定位「stop 干等回执 / 服务端与 daemon 状态脱节」类问题。只读无副作用。
export function createDebugApi({ hub }) {
  return async function handleDebugApi(req, res, url) {
    if (url.pathname !== "/api/debug/operations" || req.method !== "GET") return false;
    if (req.ctx?.role !== "admin") {
      json(res, 403, { code: "admin_required", message: "operations monitoring is admin-only" });
      return true;
    }
    const snapshot = hub.snapshot();
    const nowMs = Date.now();
    const operations = snapshot.agents
      .filter((agent) => agent.operationId)
      .map((agent) => ({
        agentId: agent.id,
        agentName: agent.displayName || agent.name,
        operationId: agent.operationId,
        operationType: agent.operationType,
        lifecycleState: agent.lifecycleState,
        launchId: agent.launchId || null,
        started: agent.started,
        error: agent.error || null,
        elapsedMs: agent.operationStartedAt ? nowMs - agent.operationStartedAt : null,
      }));
    json(res, 200, {
      ok: true,
      daemons: snapshot.daemons,
      operations,
      machines: snapshot.computers.map((machine) => ({
        id: machine.id,
        name: machine.displayName || machine.name,
        online: machine.online,
        ready: machine.ready,
        runningAgents: machine.runningAgents || [],
      })),
    });
    return true;
  };
}