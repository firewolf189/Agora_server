import crypto from "node:crypto";
import { config } from "./config.js";
import { now } from "./db.js";
import { uuid } from "./ids.js";
import { validUnicodeName } from "./nameRules.js";

export function hashComputerKey(key) {
  return crypto.createHash("sha256").update(key).digest("hex");
}

export function mintComputerKey() {
  return `sk_computer_${crypto.randomBytes(28).toString("hex")}`;
}

export function validComputerName(value) {
  return validUnicodeName(value);
}

export function canAttachComputer(db, value) {
  if (validComputerName(value)) return true;
  const legacyDottedName = typeof value === "string"
    && value.includes(".")
    && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value);
  return legacyDottedName && Boolean(getComputerByName(db, value));
}

export function getComputerById(db, id) {
  return db.prepare("SELECT * FROM computer WHERE id=? AND server_id=?").get(id, config.serverId) || null;
}

export function getComputerByName(db, name) {
  return db.prepare("SELECT * FROM computer WHERE server_id=? AND lower(name)=lower(?)")
    .get(config.serverId, name) || null;
}

export function listComputers(db) {
  return db.prepare("SELECT * FROM computer WHERE server_id=? ORDER BY created_at,name").all(config.serverId);
}

export function computerByCredential(db, key) {
  if (!key) return null;
  return db.prepare("SELECT * FROM computer WHERE server_id=? AND api_key_hash=?")
    .get(config.serverId, hashComputerKey(key)) || null;
}

export function ensureDefaultComputer(db) {
  const existing = getComputerById(db, config.machineId);
  if (!existing) {
    // 默认机器仅在全新库（computer 表为空）时 bootstrap 一次。虚拟云机器
    // （devix-cloud/fam-cloud）常驻且不可删，使表在首启后恒非空，因此用户删除
    // 默认机器后重启不会复活（表非空 → 跳过重建），它自此与普通机器无异。
    const count = Number(db.prepare("SELECT COUNT(*) AS count FROM computer").get().count);
    if (count > 0) return null;
  }
  const timestamp = now();
  db.prepare(
    `INSERT INTO computer
      (id,server_id,owner_id,server_machine_id,name,display_name,api_key_hash,created_at,last_seen_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       server_machine_id=COALESCE(computer.server_machine_id,excluded.server_machine_id),
       api_key_hash=COALESCE(computer.api_key_hash,excluded.api_key_hash),
       created_at=COALESCE(computer.created_at,excluded.created_at)`,
  ).run(
    config.machineId,
    config.serverId,
    config.humanId,
    config.serverMachineId,
    "local-computer",
    "local-computer",
    hashComputerKey(config.computerApiKey),
    timestamp,
    timestamp,
  );
  db.prepare("UPDATE member SET computer_id=? WHERE kind='agent' AND computer_id IS NULL")
    .run(config.machineId);
  return getComputerById(db, config.machineId);
}

export function createPendingComputer(db, name, { ownerId = null } = {}) {
  const id = uuid();
  db.prepare(
    `INSERT INTO computer (id,server_id,owner_id,server_machine_id,name,display_name,created_at)
     VALUES (?,?,?,?,?,?,?)`,
  ).run(id, config.serverId, ownerId, uuid(), name, name, now());
  return getComputerById(db, id);
}

export function attachComputer(db, name, { ownerId = null } = {}) {
  const existing = getComputerByName(db, name);
  const id = existing?.id || uuid();
  const apiKey = mintComputerKey();
  const timestamp = now();
  db.prepare(
    `INSERT INTO computer
      (id,server_id,owner_id,server_machine_id,name,api_key,api_key_hash,created_at,last_seen_at)
     VALUES (?,?,?,?,?,NULL,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       api_key=NULL,api_key_hash=excluded.api_key_hash,last_seen_at=excluded.last_seen_at,
       owner_id=COALESCE(computer.owner_id,excluded.owner_id)`,
  ).run(
    id,
    config.serverId,
    ownerId,
    existing?.server_machine_id || uuid(),
    name,
    hashComputerKey(apiKey),
    existing?.created_at || timestamp,
    timestamp,
  );
  return { computer: getComputerById(db, id), apiKey, resumed: Boolean(existing) };
}

export function isCloudComputer(computer) {
  return Boolean(computer) && computer.id === config.cloudComputerId;
}

export function isFamComputer(computer) {
  return Boolean(computer) && computer.id === config.famComputerId;
}

// 服务端托管的虚拟机器（devix / FAM）：不 mint computer key、无 daemon
// 连接，不可 attach / 改名 / 删除。
export function isVirtualComputer(computer) {
  return isCloudComputer(computer) || isFamComputer(computer);
}

export function ensureCloudComputer(db) {
  const timestamp = now();
  db.prepare(
    `INSERT INTO computer
      (id,server_id,server_machine_id,name,display_name,os,runtimes_json,created_at,last_seen_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       display_name=excluded.display_name,
       os=excluded.os,
       runtimes_json=excluded.runtimes_json`,
  ).run(
    config.cloudComputerId,
    config.serverId,
    config.cloudComputerId,
    "devix-cloud",
    "Devix云Agent",
    "linux",
    JSON.stringify(["cloudagent"]),
    timestamp,
    timestamp,
  );
  return getComputerById(db, config.cloudComputerId);
}

export function ensureFamComputer(db) {
  const timestamp = now();
  db.prepare(
    `INSERT INTO computer
      (id,server_id,server_machine_id,name,display_name,os,runtimes_json,created_at,last_seen_at)
     VALUES (?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       display_name=excluded.display_name,
       os=excluded.os,
       runtimes_json=excluded.runtimes_json`,
  ).run(
    config.famComputerId,
    config.serverId,
    config.famComputerId,
    "fam-cloud",
    "FAM云Agent",
    "linux",
    JSON.stringify(["fam"]),
    timestamp,
    timestamp,
  );
  return getComputerById(db, config.famComputerId);
}

export function parseRuntimes(computer) {
  try {
    const runtimes = JSON.parse(computer?.runtimes_json || "[]");
    return Array.isArray(runtimes) ? runtimes : [];
  } catch {
    return [];
  }
}

export function computerView(computer, runtime = {}) {
  const cloud = isCloudComputer(computer);
  const online = Boolean(runtime.online);
  const attached = isVirtualComputer(computer) || Boolean(computer.api_key_hash);
  return {
    id: computer.id,
    ownerId: computer.owner_id || null,
    serverMachineId: computer.server_machine_id || null,
    name: computer.name,
    displayName: computer.display_name || computer.name,
    attached,
    serverManaged: isVirtualComputer(computer),
    isDefault: computer.id === config.machineId,
    isCloud: cloud,
    hostname: computer.hostname || null,
    os: computer.os || null,
    runtimes: parseRuntimes(computer),
    daemonVersion: computer.daemon_version || null,
    readyAt: computer.ready_at || null,
    createdAt: computer.created_at || null,
    lastSeenAt: computer.last_seen_at || null,
    online,
    ready: online && Boolean(runtime.ready),
    status: online ? (runtime.ready ? "online" : "connecting") : attached ? "offline" : "waiting_attach",
  };
}

export function attachCommand(computer, publicUrl) {
  return `agora-computer attach /${config.serverSlug} --server-url ${publicUrl} --name ${computer.name}`;
}

export function installScriptUrl(computer, publicUrl) {
  return `${publicUrl}/api/computers/${computer.id}/install.sh`;
}

export function installCommand(computer, publicUrl) {
  return `curl -fsSL ${installScriptUrl(computer, publicUrl)} | bash`;
}
