// t4 patcher: wire the cloud runner into daemonWs / daemonHub / index.
import fs from "node:fs";

function patch(path, reps) {
  let s = fs.readFileSync(path, "utf8");
  for (const [a, b] of reps) {
    if (!s.includes(a)) throw new Error(`anchor missing in ${path}: ${a.slice(0, 60)}`);
    if (s.split(a).length > 2) throw new Error(`anchor ambiguous in ${path}: ${a.slice(0, 60)}`);
    s = s.replace(a, b);
  }
  fs.writeFileSync(path, s);
  console.log("patched", path);
}

const CLOUD_FNS = `  // Cloud runner frames enter the same inbound log and runtime bookkeeping as
  // websocket frames, so the outer lifecycle wrapper and the activity board
  // treat Devix agents exactly like local ones.
  function receiveCloudFrame(frame) {
    const agentId = frame.agentId;
    const member = getMemberById(db, agentId);
    if (member?.kind !== "agent" || !cloud || member.computer_id !== cloud.computerId) return;
    inbound.push(frame);
    if (inbound.length > 200) inbound.shift();
    if (frame.type === "agent:deliver:ack") {
      db.prepare(
        "UPDATE delivery SET state='acked',updated_at=? WHERE id=? AND agent_id=? AND seq=?",
      ).run(now(), frame.deliveryId, agentId, Number(frame.seq) || 0);
      events.emit("delivery.ack", frame);
      return;
    }
    const runtime = runtimeFor(agentId);
    if (frame.type === "agent:status") {
      setAgentStatus(db, agentId, frame.status);
      if (frame.status === "active" && !runtime.started) runtime.startedAt = now();
      if (frame.status !== "active") runtime.startedAt = null;
      runtime.started = frame.status === "active";
      events.emit("agent.status", { agentId, status: frame.status });
    } else if (frame.type === "agent:activity") {
      noteActivity(agentId, frame);
      events.emit("agent.activity", frame);
    } else if (frame.type === "agent:session") {
      runtime.sessionId = frame.sessionId || null;
      events.emit("agent.session", frame);
    }
  }

  // replayAgent without a daemon entry: the cloud runner has no sentDeliveries
  // set, and it calls this exactly once per successful (re)start.
  function replayCloudAgent(agentId) {
    const rows = db.prepare(
      \`SELECT * FROM delivery
       WHERE agent_id=? AND inbox_state='pending' AND state<>'failed' ORDER BY seq\`,
    ).all(agentId);
    const queue = queueFor(agentId);
    for (const row of rows) {
      const item = persistedDelivery(agentId, row);
      if (!item) continue;
      if (!queue.some((queued) => queued.deliveryId === item.deliveryId)) {
        queue.push(item);
        queue.sort((left, right) => left.seq - right.seq);
      }
      const frame = {
        type: "agent:deliver",
        agentId,
        seq: item.seq,
        deliveryId: item.deliveryId,
        message: item.view,
      };
      if (!sendToAgent(agentId, frame)) continue;
      db.prepare(
        "UPDATE delivery SET state='delivered',attempts=attempts+1,updated_at=? WHERE id=?",
      ).run(now(), item.deliveryId);
      events.emit("delivery", {
        agentId,
        deliveryId: item.deliveryId,
        deliverySeq: item.seq,
        messageSeq: Number(item.view.seq),
        replay: true,
        sent: true,
      });
    }
  }

`;const SRC = "/Users/chencheng/Documents/MAP/server/src";

patch(`${SRC}/daemonWs.js`, [
  ["  modelDetectionTimeoutMs = 8_000,\n}) {",
    "  modelDetectionTimeoutMs = 8_000,\n  cloud = null,\n}) {"],
  ["  function machineView(computer) {\n    const connections = machineConnections(computer.id);",
    "  function machineView(computer) {\n    if (cloud && computer.id === cloud.computerId) {\n      return computerView(computer, { online: true, ready: true });\n    }\n    const connections = machineConnections(computer.id);"],
  ["  function detectRuntimeModels(machineId, runtime) {\n    const entry",
    "  function detectRuntimeModels(machineId, runtime) {\n    if (cloud && machineId === cloud.computerId) {\n      const modelId = config.cloudAgent.model || \"default\";\n      return Promise.resolve({\n        machineId,\n        runtime,\n        requestId: null,\n        outcome: { kind: \"live\", retryable: false },\n        models: [{ id: modelId, label: \"Devix 默认模型\", default: true }],\n        default: modelId,\n      });\n    }\n    const entry"],
  ["    if (member?.kind !== \"agent\" || !member.computer_id) return 0;\n    let daemon",
    "    if (member?.kind !== \"agent\" || !member.computer_id) return 0;\n    if (cloud && member.computer_id === cloud.computerId) return cloud.send(agentId, frame, member);\n    let daemon"],
  ["  function handleInbound(entry, frame) {",
    CLOUD_FNS + "  function handleInbound(entry, frame) {"],
  ["    detectRuntimeModels,\n    disconnectMachine,",
    "    detectRuntimeModels,\n    receiveCloudFrame,\n    replayCloudAgent,\n    disconnectMachine,"],
]);

patch(`${SRC}/daemonHub.js`, [
  ["export function createDaemonHub({ agentOperationTimeoutMs = 15_000, ...options } = {}) {\n  const base = createBaseDaemonHub(options);",
    "export function createDaemonHub({ agentOperationTimeoutMs = 15_000, cloudRunner = null, ...options } = {}) {\n  // Cloud transport: same launchId capture as the socket.write interceptor in\n  // upgrade(), so the operation lifecycle works without a websocket.\n  const cloud = cloudRunner ? {\n    computerId: cloudRunner.computerId,\n    send(agentId, frame, member) {\n      if (frame.type === \"agent:start\") {\n        const operation = stateFor(agentId).operation;\n        if (operation?.type === \"start\" && !operation.launchId) operation.launchId = frame.launchId || uuid();\n      }\n      return cloudRunner.send(agentId, frame, member);\n    },\n  } : null;\n  const base = createBaseDaemonHub({ ...options, cloud });"],
  ["    const operations = new Map(targets.map((member) => [member.id, beginOperation(member.id, \"start\")]));\n    for (const agentId of operations.keys()) dispatching.add(agentId);",
    "    const operations = new Map(targets.map((member) => [member.id, beginOperation(member.id, \"start\")]));\n    if (cloudRunner) {\n      // Cloud session creation runs the whole system prompt as a first turn;\n      // the 15s daemon budget is far too short for that.\n      for (const member of targets) {\n        if (member.computer_id !== cloudRunner.computerId) continue;\n        const operation = operations.get(member.id);\n        clearTimeout(operation.timer);\n        operation.timer = setTimeout(() => {\n          failOperation(member.id, operation, \"start_timeout\");\n        }, cloudRunner.startTimeoutMs + 15_000);\n        operation.timer.unref();\n      }\n    }\n    for (const agentId of operations.keys()) dispatching.add(agentId);"],
  ["    detectRuntimeModels: base.detectRuntimeModels,",
    "    detectRuntimeModels: base.detectRuntimeModels,\n    receiveCloudFrame: base.receiveCloudFrame,\n    replayCloudAgent: base.replayCloudAgent,"],
  ["      machineSockets.clear();\n      base.close();",
    "      machineSockets.clear();\n      cloudRunner?.close();\n      base.close();"],
]);

patch(`${SRC}/index.js`, [
  ["import { createDaemonHub } from \"./daemonHub.js\";",
    "import { createDaemonHub } from \"./daemonHub.js\";\nimport { createCloudAgentRunner } from \"./cloudAgentRunner.js\";"],
  ["  const hub = createDaemonHub({\n    db,\n    publicUrl,\n    fanoutMode,\n    maxAgentHops,\n    modelDetectionTimeoutMs,\n    agentOperationTimeoutMs,\n  });",
    "  let cloudRunner = null;\n  if (cloudAgentEnabled()) {\n    cloudRunner = createCloudAgentRunner({\n      db,\n      publicUrl,\n      receiveFrame: (frame) => hub.receiveCloudFrame(frame),\n      replay: (agentId) => hub.replayCloudAgent(agentId),\n    });\n  }\n  const hub = createDaemonHub({\n    db,\n    publicUrl,\n    fanoutMode,\n    maxAgentHops,\n    modelDetectionTimeoutMs,\n    agentOperationTimeoutMs,\n    cloudRunner,\n  });"],
]);

console.log("t4 patch complete");