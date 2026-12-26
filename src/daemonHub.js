import { EventEmitter } from "node:events";
import { computerByCredential } from "./computers.js";
import { createDaemonHub as createBaseDaemonHub } from "./daemonWs.js";
import { uuid } from "./ids.js";
import { bearer, getMemberById, setAgentStatus } from "./members.js";

function decodeServerFrame(chunk) {
  if (!Buffer.isBuffer(chunk) || chunk.length < 2 || (chunk[0] & 0x0f) !== 0x1) return null;
  let length = chunk[1] & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (chunk.length < 4) return null;
    length = chunk.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (chunk.length < 10) return null;
    length = Number(chunk.readBigUInt64BE(2));
    offset = 10;
  }
  if (chunk.length < offset + length) return null;
  try {
    return JSON.parse(chunk.subarray(offset, offset + length).toString("utf8"));
  } catch {
    return null;
  }
}

export function createDaemonHub({ agentOperationTimeoutMs = 15_000, cloudRunner = null, famRunner = null, ...options } = {}) {
  // Cloud transport: same launchId capture as the socket.write interceptor in
  // upgrade(), so the operation lifecycle works without a websocket.
  const cloud = cloudRunner ? {
    computerId: cloudRunner.computerId,
    send(agentId, frame, member) {
      if (frame.type === "agent:start") {
        const operation = stateFor(agentId).operation;
        if (operation?.type === "start" && !operation.launchId) operation.launchId = frame.launchId || uuid();
      }
      return cloudRunner.send(agentId, frame, member);
    },
  } : null;
  // FAM transport mirrors the cloud one: capture launchId on agent:start so
  // the operation lifecycle settles from the runner's status frames.
  const fam = famRunner ? {
    computerId: famRunner.computerId,
    send(agentId, frame, member) {
      if (frame.type === "agent:start") {
        const operation = stateFor(agentId).operation;
        if (operation?.type === "start" && !operation.launchId) operation.launchId = frame.launchId || uuid();
      }
      return famRunner.send(agentId, frame, member);
    },
  } : null;
  const base = createBaseDaemonHub({ ...options, cloud, fam });
  const { db } = options;
  const events = new EventEmitter();
  const states = new Map();
  const machineSockets = new Map();
  const seenStatusFrames = new WeakSet();
  const dispatching = new Set();
  let closing = false;

  function stateFor(agentId) {
    if (!states.has(agentId)) {
      states.set(agentId, {
        started: false,
        lifecycleState: "stopped",
        activeLaunchId: null,
        failedLaunchId: null,
        operation: null,
        error: null,
      });
    }
    return states.get(agentId);
  }

  function statusFor(state) {
    return state.started ? "active" : "inactive";
  }

  function stateView(agentId, state = stateFor(agentId)) {
    const operation = state.operation;
    return {
      agentId,
      status: statusFor(state),
      started: state.started,
      lifecycleState: state.lifecycleState,
      operationId: operation?.id || null,
      operationType: operation?.type || null,
      operationStartedAt: operation?.startedAt || null,
      launchId: operation?.launchId || state.activeLaunchId || state.failedLaunchId || null,
      error: state.error || null,
    };
  }

  function emitState(agentId, { persist = false } = {}) {
    const state = stateFor(agentId);
    if (persist) setAgentStatus(db, agentId, statusFor(state));
    events.emit("agent.status", stateView(agentId, state));
  }

  function restorePersistedState(agentId) {
    setAgentStatus(db, agentId, statusFor(stateFor(agentId)));
  }

  function settleOperation(agentId, operation, result) {
    if (!operation || stateFor(agentId).operation !== operation) return false;
    clearTimeout(operation.timer);
    stateFor(agentId).operation = null;
    operation.resolve({
      agentId,
      action: operation.type,
      launchId: operation.launchId || operation.previousLaunchId,
      ...result,
    });
    return true;
  }

  function failOperation(agentId, operation, error) {
    const state = stateFor(agentId);
    if (!operation || state.operation !== operation) return;
    // 传输层缺席（机器离线/断连）不是启动失败：进程可能一直活着，只是够不着。
    // 用 machine_offline 中性态，避免把连接问题渲染成红色「启动失败」。
    const transportAbsent = error === "machine_unavailable" || error === "machine_disconnected";
    if (operation.type === "start") {
      state.started = false;
      if (transportAbsent) {
        state.lifecycleState = "machine_offline";
        state.failedLaunchId = null;
      } else {
        state.lifecycleState = "start_failed";
        state.failedLaunchId = operation.launchId;
      }
      state.activeLaunchId = null;
    } else {
      // stop 失败不能宣称进程已停：started 保持不变。机器离线时同样按
      // stop_failed 结算（在途操作要立即失败），离线展示交给宽限到期后的状态。
      state.lifecycleState = "stop_failed";
    }
    state.error = error;
    settleOperation(agentId, operation, { ok: false, started: state.started, state: state.lifecycleState, error });
    emitState(agentId, { persist: true });
  }

  function beginOperation(agentId, type) {
    const state = stateFor(agentId);
    if (state.operation) {
      settleOperation(agentId, state.operation, {
        ok: false,
        started: state.started,
        state: state.lifecycleState,
        error: "operation_superseded",
      });
    }
    const operation = {
      id: uuid(),
      type,
      startedAt: Date.now(),
      launchId: null,
      previousLaunchId: state.activeLaunchId,
      previousStarted: state.started,
      timer: null,
      resolve: null,
      promise: null,
    };
    operation.promise = new Promise((resolve) => { operation.resolve = resolve; });
    operation.timer = setTimeout(() => {
      failOperation(agentId, operation, type === "start" ? "start_timeout" : "stop_timeout");
    }, agentOperationTimeoutMs);
    operation.timer.unref();
    state.operation = operation;
    state.lifecycleState = type === "start" ? "starting" : "stopping";
    state.error = null;
    state.failedLaunchId = null;
    emitState(agentId);
    return operation;
  }

  function completeStart(agentId, operation, launchId) {
    const state = stateFor(agentId);
    state.started = true;
    state.lifecycleState = "running";
    state.activeLaunchId = launchId || operation.launchId;
    state.failedLaunchId = null;
    state.error = null;
    settleOperation(agentId, operation, { ok: true, started: true, state: "running", error: null });
    emitState(agentId, { persist: true });
  }

  function completeStop(agentId, operation) {
    const state = stateFor(agentId);
    state.started = false;
    state.lifecycleState = "stopped";
    state.activeLaunchId = null;
    state.failedLaunchId = null;
    state.error = null;
    settleOperation(agentId, operation, { ok: true, started: false, state: "stopped", error: null });
    emitState(agentId, { persist: true });
  }

  function handleStatusFrame(frame) {
    const agentId = frame.agentId;
    const state = stateFor(agentId);
    const operation = state.operation;
    const launchId = typeof frame.launchId === "string" ? frame.launchId : null;
    if (operation?.type === "start") {
      if (operation.launchId && launchId !== operation.launchId) {
        restorePersistedState(agentId);
        return;
      }
      if (frame.status === "active") completeStart(agentId, operation, launchId);
      else if (frame.status === "inactive") failOperation(agentId, operation, "start_rejected");
      return;
    }
    if (operation?.type === "stop") {
      if (frame.status !== "inactive") {
        restorePersistedState(agentId);
        return;
      }
      if (launchId && operation.previousLaunchId && launchId !== operation.previousLaunchId) {
        restorePersistedState(agentId);
        return;
      }
      completeStop(agentId, operation);
      return;
    }
    if (state.lifecycleState === "start_failed" && launchId && launchId === state.failedLaunchId) {
      restorePersistedState(agentId);
      return;
    }
    if (frame.status === "active") {
      state.started = true;
      state.lifecycleState = "running";
      state.activeLaunchId = launchId || state.activeLaunchId;
      state.error = null;
    } else if (frame.status === "inactive") {
      if (launchId && state.activeLaunchId && launchId !== state.activeLaunchId) {
        restorePersistedState(agentId);
        return;
      }
      state.started = false;
      state.lifecycleState = "stopped";
      state.activeLaunchId = null;
      state.error = null;
    } else {
      return;
    }
    emitState(agentId, { persist: true });
  }

  function withCompletion(result, operation) {
    const completion = operation?.promise || Promise.resolve({
      ok: true,
      started: false,
      state: "stopped",
      error: null,
    });
    Object.defineProperty(result, "completion", { value: completion, enumerable: false });
    return result;
  }

  function startAgents(targets, overrides = {}, options = {}) {
    const operations = new Map(targets.map((member) => [member.id, beginOperation(member.id, "start")]));
    if (cloudRunner) {
      // Cloud session creation runs the whole system prompt as a first turn;
      // the 15s daemon budget is far too short for that.
      for (const member of targets) {
        if (member.computer_id !== cloudRunner.computerId) continue;
        const operation = operations.get(member.id);
        clearTimeout(operation.timer);
        operation.timer = setTimeout(() => {
          failOperation(member.id, operation, "start_timeout");
        }, cloudRunner.startTimeoutMs + 15_000);
        operation.timer.unref();
      }
    }
    for (const agentId of operations.keys()) dispatching.add(agentId);
    let result;
    try {
      result = base.startAgents(targets, overrides, options);
    } finally {
      for (const agentId of operations.keys()) dispatching.delete(agentId);
    }
    result.results.forEach((item) => {
      const operation = operations.get(item.agentId);
      item.launchId = operation.launchId;
      item.operationId = operation.id;
      item.lifecycleState = stateFor(item.agentId).lifecycleState;
      if (!item.sent) failOperation(item.agentId, operation, "machine_unavailable");
    });
    for (const [agentId, operation] of operations) {
      if (stateFor(agentId).operation === operation) emitState(agentId);
    }
    const primary = operations.values().next().value;
    return withCompletion(result, primary);
  }

  function stopAgents(targets, options = {}) {
    const operations = new Map(targets.map((member) => [member.id, beginOperation(member.id, "stop")]));
    for (const agentId of operations.keys()) dispatching.add(agentId);
    let result;
    try {
      result = base.stopAgents(targets, options);
    } finally {
      for (const agentId of operations.keys()) dispatching.delete(agentId);
    }
    result.results.forEach((item) => {
      const operation = operations.get(item.agentId);
      item.launchId = operation.launchId;
      item.operationId = operation.id;
      if (!item.sent) failOperation(item.agentId, operation, "machine_unavailable");
      else if (item.alreadyStopped) {
        // daemon 在线但其运行集不含该 agent：它本就没在跑，daemon 不会回 inactive
        // 回执（无进程时静默 return）。直接按停止成功结算，避免干等 15s stop_timeout。
        completeStop(item.agentId, operation);
      }
      item.lifecycleState = stateFor(item.agentId).lifecycleState;
    });
    for (const [agentId, operation] of operations) {
      if (stateFor(agentId).operation === operation) emitState(agentId);
    }
    const primary = operations.values().next().value;
    return withCompletion(result, primary);
  }

  async function restartAgent(member) {
    const state = stateFor(member.id);
    if (state.started || state.operation) {
      const stopped = stopAgents([member], { strict: true });
      const stopResult = await stopped.completion;
      if (!stopResult.ok) return { sent: stopped.sent === 1, ...stopResult };
    }
    const current = getMemberById(db, member.id) || member;
    const started = startAgents([current], {}, { strict: true });
    const startResult = await started.completion;
    return { sent: started.sent === 1, ...startResult };
  }

  // 方案 A 开机自愈：云端 runner 的 started 状态在服务端内存里，重启即丢；
  // 这里把重启前仍 active 的云端 agent 主动拉起（Devix 走 cloud_agent_state
  // 会话恢复、FAM 走 fam_context_map 上下文恢复）。本地 agent 由 daemon 重连
  // 的 ready.runningAgents 帧自动对账，不在此处理。幂等：已在跑/操作中的跳过。
  function resumeCloudAgents() {
    const computerIds = [cloudRunner?.computerId, famRunner?.computerId].filter(Boolean);
    if (!computerIds.length) return { resumed: 0, results: [] };
    const placeholders = computerIds.map(() => "?").join(",");
    const rows = db.prepare(
      `SELECT * FROM member WHERE kind='agent' AND status='active' AND computer_id IN (${placeholders})`,
    ).all(...computerIds);
    const targets = rows.filter((row) => {
      const state = stateFor(row.id);
      return !state.started && !state.operation;
    });
    if (!targets.length) return { resumed: 0, results: [] };
    const result = startAgents(targets);
    return { resumed: targets.length, ...result };
  }

  function upgrade(req, socket) {
    const computer = computerByCredential(db, bearer(req));
    if (computer) {
      if (!machineSockets.has(computer.id)) machineSockets.set(computer.id, new Set());
      machineSockets.get(computer.id).add(socket);
      socket.once("close", () => {
        const sockets = machineSockets.get(computer.id);
        sockets?.delete(socket);
        if (!sockets?.size) machineSockets.delete(computer.id);
      });
      const write = socket.write.bind(socket);
      socket.write = (chunk, ...args) => {
        const frame = decodeServerFrame(chunk);
        if (frame?.type === "agent:start") {
          const operation = stateFor(frame.agentId).operation;
          if (operation?.type === "start" && !operation.launchId) operation.launchId = frame.launchId || uuid();
        }
        return write(chunk, ...args);
      };
    }
    base.upgrade(req, socket);
  }

  function disconnectMachine(machineId) {
    const sockets = [...(machineSockets.get(machineId) || [])];
    for (const socket of sockets) socket.destroy();
    return sockets.length;
  }

  for (const type of ["message.created", "files.changed", "thread.replies.changed", "machine.status", "machine.upgrade", "delivery", "delivery.ack", "agent.session"]) {
    base.events.on(type, (data) => events.emit(type, data));
  }
  // 机器整体离线时，在途 start/stop 不能干等超时：立即按 machine_disconnected
  // 结算。无操作的 agent 不动，交给断连宽限期对账，避免徽章瞬间翻转。
  base.events.on("machine.status", (view) => {
    if (closing || view.online) return;
    for (const [agentId, state] of states) {
      if (!state.operation) continue;
      if (getMemberById(db, agentId)?.computer_id !== view.id) continue;
      failOperation(agentId, state.operation, "machine_disconnected");
    }
  });
  base.events.on("agent.activity", (frame) => {
    const state = stateFor(frame.agentId);
    if (state.lifecycleState === "start_failed" && frame.launchId === state.failedLaunchId && frame.detail) {
      state.error = String(frame.detail).slice(0, 500);
      emitState(frame.agentId);
    }
    events.emit("agent.activity", frame);
  });
  base.events.on("agent.status", (status) => {
    if (closing || dispatching.has(status.agentId)) return;
    const raw = base.snapshot().inbound.at(-1);
    if (raw?.type === "agent:status" && raw.agentId === status.agentId && !seenStatusFrames.has(raw)) {
      seenStatusFrames.add(raw);
      handleStatusFrame(raw);
      return;
    }
    const state = stateFor(status.agentId);
    if (raw?.type === "ready" && status.status === "active") {
      if (state.operation) {
        restorePersistedState(status.agentId);
        return;
      }
      state.started = true;
      state.lifecycleState = "running";
      state.activeLaunchId = null;
      state.failedLaunchId = null;
      state.error = null;
      emitState(status.agentId, { persist: true });
    } else if (status.status === "inactive") {
      if (state.operation) {
        failOperation(status.agentId, state.operation, "machine_disconnected");
        return;
      }
      // reason=machine_disconnected：宽限到期机器仍离线，中性离线态；
      // 无 reason：ready 对账确认 daemon 运行集不含它，真实停跑。
      const offline = status.reason === "machine_disconnected";
      state.started = false;
      state.lifecycleState = offline ? "machine_offline" : "stopped";
      state.activeLaunchId = null;
      state.failedLaunchId = null;
      state.error = offline ? "machine_disconnected" : null;
      emitState(status.agentId, { persist: true });
    }
  });

  return {
    events,
    broadcast: base.broadcast,
    deliver: base.deliver,
    drainEvents: base.drainEvents,
    consumeRead: base.consumeRead,
    consumeResponded: base.consumeResponded,
    reconcileInbox: base.reconcileInbox,
    peekInbox: base.peekInbox,
    peekWakeHints: base.peekWakeHints,
    noteSend: base.noteSend,
    noteMessage: base.noteMessage,
    detectRuntimeModels: base.detectRuntimeModels,
    requestComputerUpgrade: base.requestComputerUpgrade,
    getUpgradeStatus: base.getUpgradeStatus,
    receiveCloudFrame: base.receiveCloudFrame,
    replayCloudAgent: base.replayCloudAgent,
    emitActivity(agentId, frame) {
      base.noteActivity(agentId, {
        type: "agent:activity",
        agentId,
        ...frame,
      });
    },
    isStarted(agentId) {
      return stateFor(agentId).started;
    },
    snapshot() {
      const snapshot = base.snapshot();
      snapshot.agents = snapshot.agents.map((agent) => ({ ...agent, ...stateView(agent.id) }));
      return snapshot;
    },
    startAgents,
    stopAgents,
    restartAgent,
    resumeCloudAgents,
    disconnectMachine,
    upgrade,
    close() {
      closing = true;
      for (const [agentId, state] of states) {
        if (state.operation) failOperation(agentId, state.operation, "server_closed");
      }
      for (const sockets of machineSockets.values()) {
        for (const socket of sockets) socket.destroy();
      }
      machineSockets.clear();
      cloudRunner?.close();
      famRunner?.close();
      base.close();
    },
  };
}
