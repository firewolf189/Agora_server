import {
  attachCommand,
  computerView,
  getComputerById,
  getComputerByName,
  installCommand,
  installScriptUrl,
  isVirtualComputer,
  validComputerName,
} from "./computers.js";
import { config } from "./config.js";
import { withTransaction } from "./db.js";
import { json, parseJson } from "./http.js";

function requestError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  throw error;
}

function badRequest(code, message) {
  requestError(400, code, message);
}

function agentCount(db, computerId) {
  return Number(db.prepare(
    "SELECT COUNT(*) AS count FROM member WHERE computer_id=? AND kind='agent' AND deleted_at IS NULL",
  ).get(computerId).count);
}

export function computerManagementView(db, computer, runtime, publicUrl) {
  const count = agentCount(db, computer.id);
  return {
    ...computerView(computer, runtime),
    agentCount: count,
    deletable: !isVirtualComputer(computer) && count === 0,
    attachCommand: attachCommand(computer, publicUrl),
    installCommand: installCommand(computer, publicUrl),
    installScriptUrl: installScriptUrl(computer, publicUrl),
  };
}

export function createComputerManagementApi({ db, hub, publicUrl }) {
  return async function handleComputerManagement(req, res, url, rawBody) {
    const match = url.pathname.match(/^\/api\/computers\/([^/]+)$/);
    if (!match || (req.method !== "PATCH" && req.method !== "DELETE")) return false;
    const humanId = req.ctx?.humanId || config.humanId;
    const role = req.ctx?.role || "admin";
    const computer = getComputerById(db, decodeURIComponent(match[1]));
    if (!computer || (computer.owner_id && computer.owner_id !== humanId)) {
      json(res, 404, { code: "computer_not_found" });
      return true;
    }
    if (!computer.owner_id && role !== "admin") {
      json(res, 403, { code: "computer_owner_required", message: "shared machines can only be managed by an admin" });
      return true;
    }

    if (isVirtualComputer(computer)) {
      badRequest("cloud_computer_protected", "server-managed virtual machines cannot be edited or deleted");
    }

    if (req.method === "DELETE") {
      const count = agentCount(db, computer.id);
      if (count > 0) {
        requestError(409, "computer_has_agents", "move or delete all agents before deleting this machine");
      }
      const disconnected = hub.disconnectMachine(computer.id);
      withTransaction(db, () => {
        db.prepare("UPDATE computer SET api_key=NULL,api_key_hash=NULL WHERE id=?").run(computer.id);
        db.prepare("DELETE FROM computer WHERE id=?").run(computer.id);
      });
      hub.events.emit("machine.status", { id: computer.id, deleted: true });
      json(res, 200, {
        ok: true,
        deleted: true,
        credentialsRevoked: true,
        disconnected,
        computerId: computer.id,
      });
      return true;
    }

    const body = parseJson(rawBody);
    if (body?.name === undefined && body?.displayName === undefined) {
      badRequest("computer_update_required", "name or displayName is required");
    }
    const attached = Boolean(computer.api_key_hash);
    if (attached && body.name !== undefined && body.name !== computer.name) {
      badRequest("computer_name_immutable", "an attached machine keeps its binding name; edit displayName instead");
    }
    let name = computer.name;
    if (!attached && body.name !== undefined) {
      name = typeof body.name === "string" ? body.name.trim() : "";
      if (!validComputerName(name)) badRequest("invalid_computer_name", "machine name is invalid");
      const conflict = getComputerByName(db, name);
      if (conflict && conflict.id !== computer.id) {
        requestError(409, "computer_name_conflict", "machine name is already in use");
      }
    }
    const displayName = body.displayName === undefined
      ? (!attached && body.name !== undefined ? name : computer.display_name || computer.name)
      : typeof body.displayName === "string" ? body.displayName.trim() : "";
    if (!displayName || displayName.length > 128) {
      badRequest("invalid_display_name", "display name is required and must be at most 128 characters");
    }
    db.prepare("UPDATE computer SET name=?,display_name=? WHERE id=?").run(name, displayName, computer.id);
    const current = getComputerById(db, computer.id);
    const runtime = hub.snapshot().computers.find((item) => item.id === computer.id);
    const view = computerManagementView(db, current, runtime, publicUrl);
    hub.events.emit("machine.status", view);
    json(res, 200, { computer: view });
    return true;
  };
}
