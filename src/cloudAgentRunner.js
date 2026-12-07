// Devix cloud agent runner. Bridges daemon-style frames (agent:start /
// agent:deliver / agent:stop) onto the CloudAgent OpenAPI and feeds daemon
// style status/activity frames back through receiveFrame, so the outer
// daemonHub lifecycle (beginOperation / completeStart / failOperation) and the
// activity board work unchanged. Delivery rows stay in the DB exactly like the
// local path; the shim consumes them through /internal/agent-api.
import { config } from "./config.js";
import { now } from "./db.js";
import { credentialFingerprint, resolveDevixConfig } from "./cloudCredentials.js";
import { buildCloudPrompt } from "./cloudPromptBuilder.js";
import { createCloudAgentClient, CloudAgentApiError } from "./cloudAgentClient.js";
import { preview, renderConcreteMessage, summarizeToolInput } from "./cloudMessageFormat.js";

function defaultBuildSystemPrompt(member, { workspacePath }) {
  return buildCloudPrompt({
    agent: {
      name: member.name,
      displayName: member.display_name || member.name,
      description: member.description || "",
    },
    runtimeContext: {
      agentId: member.id,
      serverId: config.serverId,
      machineName: "devix-cloud",
      machineId: config.cloudComputerId,
      machineHostname: "devix-sandbox",
      machineOs: "linux",
      daemonVersion: null,
      workspacePath,
    },
  });
}

export function createCloudAgentRunner({
  db,
  publicUrl,
  computerId = config.cloudComputerId,
  cloudConfig = config.cloudAgent,
  // 注入 client（测试/兼容路径）：无 per-agent 凭证行时直接使用；
  // 有凭证行时一律走 clientFor 工厂（per-agent 沙箱地址 + Token）。
  client = null,
  clientFor = (cred) => createCloudAgentClient({ ...cloudConfig, baseUrl: cred.baseUrl, token: cred.token }),
  buildSystemPrompt = defaultBuildSystemPrompt,
  // Injected in t5: async ({client, member, workspacePath, serverUrl}) => {}
  installShim = null,
  receiveFrame = () => {},
  replay = () => {},
  pollMs = cloudConfig.pollMs,
  startTimeoutMs = 120_000,
  deliverRetries = 3,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const states = new Map();
  const defaultClient = client || createCloudAgentClient(cloudConfig);
  const injectedClient = Boolean(client);
  const clientCache = new Map();
  let closing = false;

  function clientForResolved(resolved) {
    const key = credentialFingerprint(resolved.baseUrl, resolved.token);
    if (!clientCache.has(key)) clientCache.set(key, clientFor(resolved));
    return clientCache.get(key);
  }

  function stateFor(agentId) {
    if (!states.has(agentId)) {
      states.set(agentId, {
        agentId,
        launchId: null,
        sessionId: null,
        workspacePath: null,
        provider: null,
        model: null,
        cursor: 0,
        client: null,
        credentialFingerprint: null,
        clientSeq: 0,
        started: false,
        stopping: false,
        pollTimer: null,
        chain: Promise.resolve(),
      });
    }
    return states.get(agentId);
  }

  function loadState(st) {
    const row = db.prepare("SELECT * FROM cloud_agent_state WHERE agent_id=?").get(st.agentId);
    if (!row) return;
    st.sessionId = row.session_id || null;
    st.workspacePath = row.workspace_path || null;
    st.cursor = Number(row.cursor) || 0;
    st.provider = row.provider || null;
    st.model = row.model || null;
    st.credentialFingerprint = row.credential_fingerprint || null;
  }

  function persistState(st) {
    const timestamp = now();
    db.prepare(
      `INSERT INTO cloud_agent_state
        (agent_id,session_id,workspace_path,provider,model,cursor,credential_fingerprint,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(agent_id) DO UPDATE SET
         session_id=excluded.session_id,
         workspace_path=excluded.workspace_path,
         provider=excluded.provider,
         model=excluded.model,
         cursor=excluded.cursor,
         credential_fingerprint=excluded.credential_fingerprint,
         updated_at=excluded.updated_at`,
    ).run(
      st.agentId, st.sessionId, st.workspacePath, st.provider, st.model,
      st.cursor, st.credentialFingerprint, timestamp, timestamp,
    );
  }

  function emitStatus(st, status) {
    receiveFrame({ type: "agent:status", agentId: st.agentId, status, launchId: st.launchId });
  }

  function emitActivity(st, { detailKind, detail, entries = [], activityKind = null, isHeartbeat = false }) {
    st.clientSeq += 1;
    receiveFrame({
      type: "agent:activity",
      agentId: st.agentId,
      launchId: st.launchId,
      clientSeq: st.clientSeq,
      observedAtMs: Date.now(),
      detailKind,
      detail,
      activityKind,
      isHeartbeat,
      entries,
    });
  }

  // Cloud events → daemon-style activity frames. detailKind values are chosen
  // from the daemon enum the activity board already classifies: tool_use is
  // concrete work (tool_started), tool_result/thinking/text are envelope rows.
  function mapEvent(st, ev) {
    st.cursor = Math.max(st.cursor, Number(ev.cursor) || 0);
    st.clientSeq += 1;
    const observed = Date.parse(ev.timestamp || "");
    const base = {
      type: "agent:activity",
      agentId: st.agentId,
      launchId: st.launchId,
      clientSeq: st.clientSeq,
      observedAtMs: Number.isFinite(observed) ? observed : Date.now(),
      activityKind: "busy",
      isHeartbeat: false,
    };
    if (ev.type === "tool_use") {
      const toolName = ev.tool_name || "tool";
      const toolInput = summarizeToolInput(ev.tool_input);
      return {
        ...base,
        detailKind: "tool_started",
        detail: `${toolName} ${toolInput}`.trim(),
        entries: [{ kind: "tool_start", toolName, toolInput }],
      };
    }
    if (ev.type === "tool_result") {
      return {
        ...base,
        detailKind: "tool_end",
        detail: preview(ev.content),
        entries: [{ kind: "tool_end", toolName: ev.tool_name || null }],
      };
    }
    if (ev.type === "thinking") {
      return {
        ...base,
        detailKind: "thinking_started",
        detail: preview(ev.content),
        entries: [{ kind: "text", text: preview(ev.content, 400) }],
      };
    }
    return {
      ...base,
      detailKind: "model_response_started",
      detail: preview(ev.content),
      entries: [{ kind: "text", text: preview(ev.content, 400) }],
    };
  }

  function schedulePoll(st, delay) {
    if (st.pollTimer) clearTimeout(st.pollTimer);
    st.pollTimer = setTimeout(() => {
      st.pollTimer = null;
      pollOnce(st);
    }, delay);
    st.pollTimer.unref?.();
  }

  function invalidateSession(st, reason) {
    st.sessionId = null;
    st.started = false;
    if (st.pollTimer) {
      clearTimeout(st.pollTimer);
      st.pollTimer = null;
    }
    persistState(st);
    emitStatus(st, "inactive");
    emitActivity(st, { detailKind: "runtime_interrupted", detail: reason });
  }

  async function pollOnce(st) {
    if (closing || !st.started || st.stopping || !st.sessionId) return;
    const client = st.client || defaultClient;
    try {
      const res = await client.events(st.sessionId, st.cursor);
      const events = Array.isArray(res?.events) ? res.events : [];
      for (const ev of events) receiveFrame(mapEvent(st, ev));
      if (events.length) persistState(st);
      schedulePoll(st, res?.has_more ? 0 : pollMs);
    } catch (error) {
      if (error instanceof CloudAgentApiError && error.status === 404) {
        invalidateSession(st, "cloud session lost; start again to recreate it");
        return;
      }
      schedulePoll(st, Math.min(pollMs * 2, 10_000));
    }
  }

  // POST /sessions returns immediately; the system prompt is processed as the
  // first turn. Wait until that turn has actually run (processing observed then
  // finished, or events already produced) before declaring the agent active.
  async function waitForFirstTurn(st) {
    const client = st.client || defaultClient;
    const deadline = Date.now() + startTimeoutMs;
    let sawProcessing = false;
    for (;;) {
      if (closing || st.stopping) {
        throw new CloudAgentApiError("cloud start cancelled", { code: "cloud_agent_start_cancelled" });
      }
      const res = await client.events(st.sessionId, st.cursor);
      const events = Array.isArray(res?.events) ? res.events : [];
      for (const ev of events) receiveFrame(mapEvent(st, ev));
      if (res?.is_processing) sawProcessing = true;
      if (!res?.is_processing && (sawProcessing || events.length > 0)) return;
      if (Date.now() > deadline) {
        throw new CloudAgentApiError("cloud start timeout", { code: "cloud_agent_start_timeout" });
      }
      await sleep(Math.min(pollMs, 1000));
    }
  }

  async function startAgent(st, member, frame) {
    st.launchId = frame.launchId || null;
    st.stopping = false;
    loadState(st);
    // per-agent 凭证：行内非空字段优先，空字段回退 cloudConfig（env）。
    const resolved = resolveDevixConfig(db, member, cloudConfig);
    if (!resolved.complete && !(injectedClient && !resolved.hasRow)) {
      st.started = false;
      emitStatus(st, "inactive");
      emitActivity(st, {
        detailKind: "computer_operation_failed",
        detail: "Devix start failed: missing credential (configure the agent sandbox baseUrl and token, or CLOUD_AGENT_BASE_URL/CLOUD_AGENT_TOKEN)",
      });
      return;
    }
    st.client = resolved.hasRow ? clientForResolved(resolved) : defaultClient;
    const client = st.client;
    // 换凭证 = 换沙箱：旧 session 必然失效，作废重建。
    const fingerprint = credentialFingerprint(resolved.baseUrl, resolved.token);
    if (st.credentialFingerprint && st.credentialFingerprint !== fingerprint) {
      st.sessionId = null;
      st.cursor = 0;
    }
    st.credentialFingerprint = fingerprint;
    const cfg = frame.config || {};
    const provider = cloudConfig.provider || "claude";
    const model = cfg.model || cloudConfig.model || "";
    // 改名不搬家（决策 6）：workspace_path 首次落库后永远复用。
    st.workspacePath = st.workspacePath || `${cloudConfig.workspace}/agora-${member.name}`;
    st.provider = provider;
    st.model = model;
    persistState(st);
    db.prepare("UPDATE member SET workspace_path=? WHERE id=?").run(st.workspacePath, member.id);
    emitActivity(st, { detailKind: "runtime_starting", detail: "Creating Devix cloud session…" });
    try {
      // Idempotent in practice: an existing workspace may answer 4xx; the
      // session creation below is the real gate. The response carries the
      // absolute sandbox path, from which we derive HOME (the upload API does
      // not expand "~").
      const ws = await client.createWorkspace(st.workspacePath).catch(() => null);
      let homeDir = null;
      if (ws?.path && ws.path.endsWith(st.workspacePath)) {
        homeDir = ws.path.slice(0, ws.path.length - st.workspacePath.length).replace(/\/+$/, "") || "/";
      }
      if (installShim) {
        await installShim({ client, member, workspacePath: st.workspacePath, serverUrl: publicUrl, homeDir });
      }
      let sessionId = st.sessionId;
      let restored = false;
      if (sessionId) {
        try {
          await client.getSession(sessionId);
          restored = true;
        } catch {
          sessionId = null;
        }
      }
      if (!sessionId) {
        const prompt = buildSystemPrompt(member, { workspacePath: st.workspacePath, serverUrl: publicUrl });
        const created = await client.createSession({ projectPath: st.workspacePath, prompt, provider, model });
        sessionId = created?.session_id || created?.id || null;
        if (!sessionId) {
          throw new CloudAgentApiError("cloud session id missing in response", { code: "cloud_agent_bad_response" });
        }
        st.cursor = 0;
      }
      st.sessionId = sessionId;
      persistState(st);
      receiveFrame({ type: "agent:session", agentId: st.agentId, sessionId });
      if (!restored) await waitForFirstTurn(st);
      st.started = true;
      emitStatus(st, "active");
      // Flush anything owed while the session was being (re)created.
      replay(st.agentId);
      schedulePoll(st, 0);
    } catch (error) {
      st.started = false;
      persistState(st);
      emitStatus(st, "inactive");
      emitActivity(st, {
        detailKind: "computer_operation_failed",
        detail: `Devix start failed: ${error.message}`.slice(0, 500),
      });
    }
  }

  async function stopAgent(st) {
    st.stopping = true;
    st.started = false;
    if (st.pollTimer) {
      clearTimeout(st.pollTimer);
      st.pollTimer = null;
    }
    const sessionId = st.sessionId;
    persistState(st);
    // Keep session_id so the next start can restore context (决策 4).
    if (sessionId) {
      try {
        await (st.client || defaultClient).stop(sessionId);
      } catch {}
    }
    emitStatus(st, "inactive");
  }

  function markDeliveryFailed(deliveryId, reason) {
    db.prepare(
      "UPDATE delivery SET state='failed',last_error=?,updated_at=? WHERE id=?",
    ).run(String(reason).slice(0, 500), now(), deliveryId);
  }

  async function deliverFrame(st, frame) {
    if (!st.started || !st.sessionId) {
      markDeliveryFailed(frame.deliveryId, "cloud_agent_not_started");
      return;
    }
    const client = st.client || defaultClient;
    const text = renderConcreteMessage(frame.message);
    let lastError = null;
    for (let attempt = 1; attempt <= deliverRetries; attempt += 1) {
      try {
        // Busy sessions accept the message and interrupt the current turn
        // (probe conclusion 3): human priority holds without a notice mode.
        await client.sendMessage(st.sessionId, text);
        receiveFrame({
          type: "agent:deliver:ack",
          agentId: st.agentId,
          deliveryId: frame.deliveryId,
          seq: frame.seq,
        });
        return;
      } catch (error) {
        lastError = error;
        if (error instanceof CloudAgentApiError && error.status === 404) {
          invalidateSession(st, "cloud session lost during delivery");
          break;
        }
        await sleep(Math.min(500 * attempt, 2000));
      }
    }
    markDeliveryFailed(frame.deliveryId, lastError?.message || "cloud_agent_send_failed");
    emitActivity(st, {
      detailKind: "computer_operation_failed",
      detail: `Devix delivery failed: ${lastError?.message}`.slice(0, 500),
    });
  }

  // Transport entry point, called synchronously from daemonWs.sendToAgent.
  // Returns 1 when the frame was accepted for async processing, 0 otherwise.
  function send(agentId, frame, member) {
    if (closing) return 0;
    const st = stateFor(agentId);
    if (frame.type === "agent:start") {
      st.chain = st.chain.then(() => startAgent(st, member, frame)).catch(() => {});
      return 1;
    }
    if (frame.type === "agent:stop") {
      st.chain = st.chain.then(() => stopAgent(st)).catch(() => {});
      return 1;
    }
    if (frame.type === "agent:deliver") {
      if (!st.started || !st.sessionId) return 0;
      st.chain = st.chain.then(() => deliverFrame(st, frame)).catch(() => {});
      return 1;
    }
    return 0;
  }

  function close() {
    closing = true;
    for (const st of states.values()) {
      if (st.pollTimer) clearTimeout(st.pollTimer);
      st.pollTimer = null;
      st.started = false;
    }
  }

  return {
    computerId,
    startTimeoutMs,
    send,
    close,
    isStarted(agentId) {
      return Boolean(states.get(agentId)?.started);
    },
    stateView(agentId) {
      const st = states.get(agentId);
      if (!st) return null;
      return {
        agentId,
        sessionId: st.sessionId,
        workspacePath: st.workspacePath,
        cursor: st.cursor,
        started: st.started,
      };
    },
  };
}
