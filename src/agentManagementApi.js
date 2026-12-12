import { syncGeneralMembers } from "./channels.js";
import { agentAvatarValue } from "./avatars.js";
import {
  cloudCredentialView,
  deleteCloudCredential,
  getCloudCredential,
  isCloudRuntime,
  normalizeCredentialInput,
  saveCloudCredential,
} from "./cloudCredentials.js";
import { getComputerById, parseRuntimes } from "./computers.js";
import { config } from "./config.js";
import { normalizeMentionKey, now, withTransaction } from "./db.js";
import { json, parseJson } from "./http.js";
import {
  assertAgentDisplayNameAvailable,
  getMemberById,
  publicMember,
  withAgentDisplayNameValidation,
} from "./members.js";

function requestError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  throw error;
}

function badRequest(code, message) {
  requestError(400, code, message);
}

function descriptionValue(value) {
  if (value == null) return null;
  if (typeof value !== "string") badRequest("invalid_description", "description must be a string");
  const description = value.trim();
  if (description.length > 4000) {
    badRequest("invalid_description", "description must be at most 4000 characters");
  }
  return description || null;
}

function agentView(member, runtime = {}, computer = null, credential = null) {
  return {
    ...publicMember(member),
    computerId: member.computer_id || null,
    computerName: computer?.display_name || computer?.name || null,
    workspacePath: member.workspace_path || null,
    cloudCredential: credential,
    started: runtime.started || false,
    pending: runtime.pending || 0,
    sends: runtime.sends || 0,
    lastSeenSeq: runtime.lastSeenSeq || 0,
    sessionId: runtime.sessionId || null,
    activity: runtime.activity || null,
    lifecycleState: runtime.lifecycleState || (runtime.started ? "running" : "stopped"),
    operationId: runtime.operationId || null,
    operationType: runtime.operationType || null,
    launchId: runtime.launchId || null,
    lifecycleError: runtime.error || null,
  };
}

export function createAgentManagementApi({ db, hub }) {
  function currentView(agentId) {
    const member = getMemberById(db, agentId);
    if (!member) return null;
    const runtime = hub.snapshot().agents.find((agent) => agent.id === agentId);
    return agentView(member, runtime, getComputerById(db, member.computer_id), cloudCredentialView(db, member));
  }

  function completedWithoutSend(runtime) {
    return {
      ok: true,
      sent: false,
      started: runtime.started,
      state: runtime.lifecycleState,
      error: null,
      launchId: runtime.launchId,
    };
  }

  return async function handleAgentManagement(req, res, url, rawBody) {
    const controlMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/(start|stop)$/);
    const agentMatch = url.pathname.match(/^\/api\/agents\/([^/]+)$/);
    if (!controlMatch && !agentMatch) return false;
    if (controlMatch && req.method !== "POST") return false;
    if (agentMatch && req.method !== "PATCH" && req.method !== "DELETE") return false;

    const humanId = req.ctx?.humanId || config.humanId;
    const agentId = decodeURIComponent((controlMatch || agentMatch)[1]);
    const member = getMemberById(db, agentId);
    if (member?.kind !== "agent" || member.creator_id !== humanId) {
      json(res, 404, { code: "agent_not_found" });
      return true;
    }

    if (controlMatch) {
      const action = controlMatch[2];
      const before = currentView(agentId);
      let dispatched = null;
      let result;
      if (action === "start" && before.started && !before.operationId) {
        result = completedWithoutSend(before);
      } else if (action === "stop" && !before.started && !before.operationId
        && ["stopped", "start_failed", "machine_offline"].includes(before.lifecycleState)) {
        result = completedWithoutSend(before);
      } else {
        dispatched = action === "start"
          ? hub.startAgents([member], {}, { strict: true })
          : hub.stopAgents([member], { strict: true });
        result = await dispatched.completion;
      }
      json(res, 200, {
        ok: result.ok,
        sent: dispatched ? dispatched.sent === 1 : false,
        operation: result,
        agent: currentView(agentId),
      });
      return true;
    }

    if (req.method === "DELETE") {
      const force = url.searchParams.get("force") === "true";
      const before = currentView(agentId);
      let stopResult = completedWithoutSend(before);
      if (before.started || before.operationId) {
        const stopped = hub.stopAgents([member], { strict: !force });
        if (force) {
          // 强制删除：尽力送达 stop 帧但不等待回执，避免 daemon 状态脱节时
          // 被 15s stop_timeout 卡住。进程可能仍在机器上运行，响应中明确警示。
          stopResult = {
            ok: true,
            sent: stopped.sent === 1,
            started: before.started,
            state: "forced",
            error: null,
            forced: true,
          };
        } else {
          stopResult = { sent: stopped.sent === 1, ...await stopped.completion };
          if (!stopResult.ok) {
            json(res, 409, {
              code: "agent_stop_required",
              message: "the agent must acknowledge stopping before it can be deleted; retry with ?force=true to delete without the stop acknowledgement",
              stopResult,
              agent: currentView(agentId),
            });
            return true;
          }
        }
      }
      withTransaction(db, () => {
        const timestamp = now();
        db.prepare("UPDATE member SET deleted_at=?,status='inactive' WHERE id=?").run(timestamp, agentId);
        db.prepare("UPDATE channel_member SET left_at=? WHERE member_id=? AND left_at IS NULL")
          .run(timestamp, agentId);
        db.prepare("UPDATE channel SET default_agent_id=NULL WHERE default_agent_id=?").run(agentId);
        deleteCloudCredential(db, agentId);
        syncGeneralMembers(db, humanId);
      });
      json(res, 200, {
        ok: true,
        deleted: true,
        forced: force || undefined,
        warning: force && (before.started || before.operationId)
          ? "force delete: the stop was not acknowledged; the agent process may still be running on its machine"
          : undefined,
        stopSent: stopResult.sent || false,
        stopResult,
        agentId,
      });
      return true;
    }

    const body = parseJson(rawBody);
    if (body?.restart !== undefined && typeof body.restart !== "boolean") {
      badRequest("invalid_restart", "restart must be a boolean");
    }
    if (body?.name !== undefined && body.name !== member.name) {
      badRequest("agent_name_immutable", "internal agent name cannot be changed");
    }
    const displayName = body?.displayName === undefined
      ? member.display_name || member.name
      : typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!displayName || displayName.length > 128) {
      badRequest("invalid_display_name", "display name is required and must be at most 128 characters");
    }
    const description = body?.description === undefined
      ? member.description
      : descriptionValue(body.description);
    const computer = body?.computerId === undefined
      ? getComputerById(db, member.computer_id)
      : getComputerById(db, body.computerId);
    if (!computer || (computer.owner_id && computer.owner_id !== humanId)) {
      badRequest("computer_not_found", "machine does not exist");
    }
    const runtime = body?.runtime === undefined
      ? member.runtime
      : typeof body.runtime === "string" ? body.runtime.trim() : "";
    if ((body?.runtime !== undefined || body?.computerId !== undefined)
      && !parseRuntimes(computer).includes(runtime)) {
      badRequest("invalid_runtime", "runtime was not reported by the selected machine");
    }
    const model = body?.model === undefined
      ? member.model
      : typeof body.model === "string" ? body.model.trim() : "";
    if (!model || model.length > 128) badRequest("invalid_model", "model is required");
    // 头像缺省不动；显式提供仅收预设白名单（null/空串回落默认）。
    // 头像不属于运行配置，不进 configurationChanged/restartRequired 判定。
    const avatarUrl = body?.avatarUrl === undefined ? member.avatar_url : agentAvatarValue(body.avatarUrl);
    assertAgentDisplayNameAvailable(db, {
      name: member.name,
      displayName,
      excludeId: agentId,
      creatorId: humanId,
    });

    // 凭证变更（per-agent 云凭证）：缺省不动；null 删除（回退 env）；
    // 对象逐字段合并（留空保持）。非云 runtime / 云端互转 → 删旧行。
    const existingCredential = getCloudCredential(db, agentId);
    let credentialChanged = false;
    let nextCredential = undefined; // undefined=不动；null=删除；对象=保存
    if (!isCloudRuntime(runtime)) {
      if (existingCredential) nextCredential = null;
    } else if (body?.cloudCredential === null) {
      if (existingCredential) nextCredential = null;
    } else if (body?.cloudCredential !== undefined) {
      nextCredential = normalizeCredentialInput(runtime, body.cloudCredential, {
        existing: existingCredential?.runtime === runtime ? existingCredential : null,
        creating: false,
      });
    } else if (existingCredential && existingCredential.runtime !== runtime) {
      nextCredential = null;
    }
    if (nextCredential === null) {
      credentialChanged = Boolean(existingCredential);
    } else if (nextCredential) {
      credentialChanged = !existingCredential
        || existingCredential.runtime !== runtime
        || existingCredential.base_url !== nextCredential.baseUrl
        || existingCredential.secret !== nextCredential.secret
        || existingCredential.user_id !== nextCredential.userId;
    }

    const before = currentView(agentId);
    const machineChanged = computer.id !== member.computer_id;
    const configurationChanged = description !== member.description
      || runtime !== member.runtime
      || model !== member.model
      || machineChanged
      || credentialChanged;
    let stopResult = null;
    let stoppedForMigration = false;

    if (machineChanged && (before.started || before.operationId)) {
      const stopped = hub.stopAgents([member], { strict: true });
      stopResult = { sent: stopped.sent === 1, ...await stopped.completion };
      if (!stopResult.ok) {
        json(res, 200, {
          ok: false,
          configSaved: false,
          restartRequired: true,
          stopResult,
          agent: currentView(agentId),
        });
        return true;
      }
      stoppedForMigration = true;
    }

    withAgentDisplayNameValidation(db, {
      name: member.name,
      displayName,
      excludeId: agentId,
      creatorId: humanId,
    }, () => {
      db.prepare(
        "UPDATE member SET display_name=?,mention_key=?,description=?,runtime=?,model=?,computer_id=?,avatar_url=? WHERE id=?",
      ).run(
        displayName,
        normalizeMentionKey(displayName),
        description,
        runtime,
        model,
        computer.id,
        avatarUrl,
        agentId,
      );
      if (nextCredential === null) deleteCloudCredential(db, agentId);
      else if (nextCredential) saveCloudCredential(db, agentId, runtime, nextCredential);
    });
    const current = getMemberById(db, agentId);

    if (body?.restart) {
      const dispatched = stoppedForMigration
        ? hub.startAgents([current], {}, { strict: true })
        : null;
      const restartResult = dispatched
        ? { sent: dispatched.sent === 1, ...await dispatched.completion }
        : await hub.restartAgent(current);
      json(res, 200, {
        ok: restartResult.ok,
        configSaved: true,
        restartRequired: !restartResult.ok && configurationChanged,
        stopResult,
        restartResult,
        agent: currentView(agentId),
      });
      return true;
    }

    const restartRequired = !stoppedForMigration && before.started && configurationChanged;
    json(res, 200, {
      ok: true,
      configSaved: true,
      restartRequired,
      stopResult,
      agent: currentView(agentId),
    });
    return true;
  };
}
