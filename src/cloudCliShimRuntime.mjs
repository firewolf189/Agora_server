// agora cloud shim runtime. Pure JS (node >= 22, built-in fetch), uploaded to
// each Devix workspace as `agora-shim.mjs`. Translates the CLI command surface
// into /internal/agent-api calls. Output formats mirror the local raft CLI
// (message headers, Read window, inbox snapshot) so the vendored prompt's
// parsing conventions hold unchanged.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, basename, resolve } from "node:path";
import { homedir } from "node:os";

function fail(code, message) {
  process.stderr.write(`Error [${code}]: ${message}\n`);
  process.exit(1);
}

function loadConfig() {
  const candidates = [];
  if (process.env.AGORA_CONFIG) candidates.push(process.env.AGORA_CONFIG);
  let dir = process.cwd();
  for (;;) {
    candidates.push(join(dir, "config.json"));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(join(homedir(), ".agora-cloud", "config.json"));
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const cfg = JSON.parse(readFileSync(path, "utf8"));
      if (cfg && cfg.serverUrl && cfg.credentialKey) return cfg;
    } catch {}
  }
  fail("CONFIG_NOT_FOUND", "No agora config.json found (cwd ancestors or ~/.agora-cloud). The platform provisions it; do not create one yourself.");
}

const cfg = loadConfig();

async function api(method, path, { body, query, form } = {}) {
  const url = new URL(cfg.serverUrl.replace(/\/+$/, "") + "/internal/agent-api" + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.credentialKey}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: form || (body !== undefined ? JSON.stringify(body) : undefined),
    });
  } catch (error) {
    fail("SERVER_UNREACHABLE", `Could not reach the Agora server: ${error.message}`);
  }
  if (method === "GET" && path.startsWith("/attachments/")) return response;
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) {
    fail(data?.code || `HTTP_${response.status}`, data?.message || data?.error || `HTTP ${response.status}`);
  }
  return data;
}

function toLocalTime(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function shortId(value) {
  const id = String(value || "");
  return id.startsWith("thread-") ? id.slice(7, 15) : id.slice(0, 8);
}

function formatTarget(m) {
  if (m.channel_type === "thread" && m.parent_channel_name) {
    const short = shortId(m.channel_name);
    return m.parent_channel_type === "dm" ? `dm:@${m.parent_channel_name}:${short}` : `#${m.parent_channel_name}:${short}`;
  }
  if (m.channel_type === "dm") return `dm:@${m.channel_name}`;
  return `#${m.channel_name}`;
}

function senderHandle(m) {
  const name = m.sender_name ?? "unknown";
  const desc = m.sender_description ?? null;
  return desc ? `@${name} — ${desc}` : `@${name}`;
}

function attachmentSuffix(attachments) {
  if (!attachments?.length) return "";
  const list = attachments.map((a) => `${a.filename} (id:${a.id})`).join(", ");
  return ` [${attachments.length} attachment${attachments.length > 1 ? "s" : ""}: ${list} — use agora attachment view to download]`;
}

function formatMessageLine(m) {
  const target = formatTarget(m);
  const msgId = m.message_id ? shortId(m.message_id) : "-";
  const time = m.timestamp ? toLocalTime(m.timestamp) : "-";
  return `[target=${target} msg=${msgId} time=${time} type=${m.sender_type}] ${senderHandle(m)}: ${m.content ?? ""}${attachmentSuffix(m.attachments)}`;
}

function formatMessages(messages) {
  if (!messages?.length) return "No new inbox messages.";
  return messages.map(formatMessageLine).join("\n");
}

function formatHistoryMessageLine(channel, m, index, total) {
  const messageId = m.id ?? m.message_id ?? "-";
  const createdAt = m.createdAt ?? m.timestamp ?? null;
  const parts = [`${index + 1}/${total}`, `seq=${m.seq ?? "-"}`, `msg=${messageId}`, `time=${createdAt ? toLocalTime(createdAt) : "-"}`];
  const senderType = m.senderType ?? m.sender_type ?? null;
  if (senderType) parts.push(`type=${senderType}`);
  if (m.threadId) parts.push(`threadId=${m.threadId}`);
  if ((m.replyCount ?? 0) > 0) parts.push(`replyCount=${m.replyCount}`);
  if (m.threadId || (m.replyCount ?? 0) > 0) {
    const isThreadTarget = /^#[^:]+:[0-9a-f]{8}$/i.test(channel) || /^dm:@[^:]+:[0-9a-f]{8}$/i.test(channel);
    if (!isThreadTarget && messageId !== "-") parts.push(`replyTarget=${channel}:${String(messageId).slice(0, 8)}`);
  }
  return `[${parts.join(" ")}] ${senderHandle(m)}: ${m.content ?? ""}${attachmentSuffix(m.attachments)}`;
}

function formatHistory(channel, data, opts = {}) {
  const messages = data.messages ?? [];
  if (!messages.length) return "No messages in this channel.";
  const count = messages.length;
  const firstSeq = messages[0]?.seq ?? "-";
  const lastSeq = messages.at(-1)?.seq ?? "-";
  const range = firstSeq === lastSeq ? String(firstSeq) : `${firstSeq}-${lastSeq}`;
  const hasOlder = Boolean(data.has_older ?? data.has_more);
  const hasNewer = Boolean(data.has_newer);
  const older = hasOlder ? `Older exist: --before ${firstSeq}.` : "No older.";
  const newer = hasNewer ? `Newer exist: --after ${lastSeq}.` : "No newer.";
  const header = [`Read window: ${count} returned, seq ${range}, oldest to newest. ${older} ${newer}`];
  if (opts.around) header.push(`Around: ${opts.around}.`);
  if ((data.last_read_seq ?? 0) > 0 && !opts.after && !opts.before && !opts.around) {
    header.push(`Server unread cursor before this read: seq ${data.last_read_seq}. Use agora message read --target "${channel}" --after ${data.last_read_seq} to browse newer messages.`);
  }
  const body = messages.map((m, i) => formatHistoryMessageLine(channel, m, i, count)).join("\n");
  return `${header.join("\n")}\n\n${body}\n\nEnd of window: ${count}/${count} shown.`;
}

function formatInbox(rows) {
  if (!rows?.length) return "Inbox: empty";
  const header = `Inbox: ${rows.length} pending target${rows.length === 1 ? "" : "s"}`;
  const lines = [header, ""];
  for (const row of rows) {
    const parts = [`pending: ${row.pendingCount} message${row.pendingCount === 1 ? "" : "s"}`];
    if (row.firstPendingMsgId) parts.push(`first msg=${shortId(row.firstPendingMsgId)}`);
    if (row.latestSenderName) parts.push(`latest sender @${row.latestSenderName}`);
    if (row.latestMsgId) parts.push(`latest msg=${shortId(row.latestMsgId)}`);
    for (const flag of row.flags || []) {
      parts.push(flag === "mention" ? "you were mentioned" : flag);
    }
    lines.push(row.target, parts.join(" · "), "");
  }
  return lines.join("\n").trimEnd();
}

// --- reminder rendering (二期设计 §5.1/§5.2，字段与 agentApiContract 逐字对齐) ---

function formatReminderSummary(r) {
  if (!r) return "Reminder updated.";
  const lines = [
    `Reminder ${r.reminderId}`,
    `  title: ${r.title}`,
    `  status: ${r.status}`,
    `  fireAt: ${r.fireAt ?? "-"}`,
  ];
  if (r.firedAt) lines.push(`  firedAt: ${r.firedAt}`);
  lines.push(`  createdAt: ${r.createdAt ?? "-"}`);
  if (r.msgRef) lines.push(`  msgRef: ${r.msgRef}`);
  if (r.msgPermalink) lines.push(`  msgPermalink: ${r.msgPermalink}`);
  if (r.recurrence) lines.push(`  repeat: ${r.recurrence.description} (${r.recurrence.kind})`);
  return lines.join("\n");
}

function formatReminderList(reminders) {
  if (!reminders?.length) return "No reminders.";
  return reminders.map((r) => {
    const parts = [r.reminderId, r.status, `next=${r.fireAt ?? "-"}`, r.title];
    if (r.recurrence?.description) parts.push(`repeat=${r.recurrence.description}`);
    return parts.join("  ");
  }).join("\n");
}

function formatReminderEvents(events) {
  if (!events?.length) return "No reminder events.";
  return events.map((e) => {
    const parts = [e.eventId, e.eventType, `actor=${e.actorType}${e.actorId ? `:${e.actorId}` : ""}`, `at=${e.occurredAt}`];
    if (e.nextFireAt) parts.push(`next=${e.nextFireAt}`);
    if (e.metadata) parts.push(`metadata=${JSON.stringify(e.metadata)}`);
    return parts.join("  ");
  }).join("\n");
}

function formatAppItem(item) {
  // 设计 §5.2：actionCli 原样展示为可直接执行的命令。服务端投影用的是本地
  // wrapper 名 raft（一期契约），云端 wrapper 名为 agora（设计 §1 命令名约定），
  // 这里仅归一首 token，保证云端可直接复制执行。
  const actionCli = typeof item.actionCli === "string" ? item.actionCli.replace(/^raft\b/, "agora") : "";
  const lines = [`[app] ${item.itemId}  ${item.title ?? ""}  ${item.summary ?? ""}`];
  if (actionCli) lines.push(`  ${actionCli}`);
  return lines.join("\n");
}

function formatInboxSnapshot(data) {
  const items = Array.isArray(data.items) ? data.items : null;
  const rows = data.rows ?? (items ? items.filter((i) => i.source === "message_target").map((i) => i.row) : []);
  const appItems = items ? items.filter((i) => i.source === "app") : [];
  const pendingApp = data.pending_app_items ?? appItems.length;
  const sections = [];
  if (rows.length) sections.push(formatInbox(rows));
  else sections.push(appItems.length ? "Inbox: 0 pending targets" : "Inbox: empty");
  for (const item of appItems) sections.push(formatAppItem(item));
  sections.push(`pending_app_items=${pendingApp}`);
  const acknowledged = data.acknowledged_app_sources ?? [];
  if (acknowledged.length) {
    sections.push([
      "Acknowledged app sources:",
      ...acknowledged.map((s) => `  ${s.appId}  ${s.itemId}  acknowledgedAtMs=${s.acknowledgedAtMs}`),
    ].join("\n"));
  }
  return sections.join("\n\n");
}

// --delay-seconds 兼容纯秒数与本地 CLI 的时长写法（30s/15m/2h/1d）。
function parseDurationSeconds(value) {
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const match = raw.match(/^(\d+)(s|m|h|d)$/);
  if (match) return Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[match[2]];
  fail("INVALID_ARG", `--delay-seconds must be seconds or a duration like 30s/15m/2h/1d (got: ${raw})`);
}

function reminderIdArg(args) {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!id) fail("INVALID_ARG", "--id is required");
  return id;
}

function renderSearchSource(r) {
  if (r.channelType === "thread") {
    const short = typeof r.channelName === "string" && r.channelName.startsWith("thread-")
      ? r.channelName.slice(7)
      : r.threadId ? String(r.threadId).slice(0, 8) : r.channelName;
    const parent = r.parentChannelName ?? "unknown";
    return r.parentChannelType === "dm" ? `dm:${parent}:${short}` : `thread:${parent}:${short}`;
  }
  if (r.channelType === "dm") return `dm:${r.channelName ?? "unknown"}`;
  return `channel:${r.channelName ?? "unknown"}`;
}

function renderSearchPreview(content, query) {
  const text = String(content ?? "");
  let out = text.length > 600 ? `${text.slice(0, 600)}…` : text;
  const terms = String(query || "").trim().split(/\s+/).filter(Boolean);
  if (terms.length) {
    const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    out = out.replace(new RegExp(escaped.join("|"), "gi"), (m) => `<match>${m}</match>`);
  }
  return out;
}

function formatSearchResults(query, data) {
  if (!data.results?.length) return "No search results.";
  const trimmedQuery = String(query || "").trim();
  const formatted = data.results.map((r) => [
    `<result ref="msg:${r.id}">`,
    `Source: ${renderSearchSource(r)}`,
    `Sender: ${r.senderName ?? "unknown"}${r.senderType ? ` (${r.senderType})` : ""}`,
    `Time: ${r.createdAt ? toLocalTime(r.createdAt) : "-"}`,
    "",
    "<preview>",
    renderSearchPreview(r.content ?? r.snippet ?? "", trimmedQuery),
    "</preview>",
    "</result>",
  ].join("\n")).join("\n\n");
  const label = data.results.length === 1 ? "result" : "results";
  const header = trimmedQuery
    ? `Search results for: "${trimmedQuery}" (${data.results.length} ${label})`
    : `Filtered message results (${data.results.length} ${label})`;
  return [header, "", formatted, "", "If a result may be relevant but its preview is not enough, read the surrounding context for that result before answering."].join("\n");
}

function roleLabel(role) {
  return role && role !== "member" ? ` (${role})` : "";
}

function agentRosterName(agent) {
  const displayName = agent.displayName || agent.name;
  return displayName === agent.name ? `@${displayName}` : `@${displayName} (account: ${agent.name})`;
}

function agentStatusLabel(agent) {
  const lifecycle = agent.status?.trim() || "unknown";
  const activity = agent.activity?.trim();
  if (!activity) return lifecycle;
  const withDetail = agent.activityDetail?.trim() ? `${activity}: ${agent.activityDetail.trim()}` : activity;
  return activity === lifecycle ? lifecycle : `${lifecycle}; ${withDetail}`;
}

function formatChannelMembers(data) {
  const ref = data.channel?.ref ?? "(unknown)";
  const type = data.channel?.type ? ` (${data.channel.type})` : "";
  const agents = data.agents ?? [];
  const humans = data.humans ?? [];
  let text = "## Channel Members\n\n";
  text += `Channel: ${ref}${type}\n`;
  text += "Members means join/post authority for this surface.\n\n";
  text += "### Agents\n";
  text += "Role labels show server-level owner/admin authority; no role label means ordinary member.\n";
  if (agents.length) {
    for (const a of agents) {
      const line = `  - ${agentRosterName(a)} (${agentStatusLabel(a)})${roleLabel(a.role)}`;
      text += a.description ? `${line} — ${a.description}\n` : `${line}\n`;
    }
  } else text += "  (none)\n";
  text += "\n### Humans\n";
  text += "Role labels show server-level owner/admin authority; no role label means ordinary member.\n";
  if (humans.length) {
    for (const u of humans) {
      const line = `  - @${u.name}${roleLabel(u.role)}`;
      text += u.description ? `${line} — ${u.description}\n` : `${line}\n`;
    }
  } else text += "  (none)\n";
  return text;
}

function formatRuntimeContext(ctx) {
  if (!ctx) return "";
  const lines = [
    "### Current Runtime",
    "Authoritative context for this agent process. Do not infer computer identity from hostname or cwd when this section is present.",
  ];
  if (ctx.agentId) lines.push(`- Agent ID: ${ctx.agentId}`);
  if (ctx.runtime) lines.push(`- Runtime: ${ctx.runtime}`);
  if (ctx.model) lines.push(`- Model: ${ctx.model}`);
  if (ctx.serverId) lines.push(`- Server ID: ${ctx.serverId}`);
  if (ctx.machineName || ctx.machineId) {
    const label = ctx.machineName && ctx.machineId ? `${ctx.machineName} (${ctx.machineId})` : ctx.machineName || ctx.machineId;
    lines.push(`- Computer: ${label}`);
  }
  if (ctx.machineHostname) lines.push(`- Hostname: ${ctx.machineHostname}`);
  if (ctx.machineOs) lines.push(`- OS: ${ctx.machineOs}`);
  if (ctx.workspacePath) lines.push(`- Workspace: ${ctx.workspacePath}`);
  return lines.length > 2 ? `${lines.join("\n")}\n\n` : "";
}

function formatServerSummary(data) {
  const channels = data.channels ?? [];
  const agents = data.agents ?? [];
  const humans = data.humans ?? [];
  const joined = channels.filter((c) => c.joined).length;
  return [
    "## Server",
    "",
    `Channels: ${channels.length} visible (${joined} joined)`,
    `Agents: ${agents.length}`,
    `Humans: ${humans.length}`,
    "",
    "Narrow queries:",
    "- agora server info --channels",
    "- agora server info --agents",
    "- agora server info --humans",
    "",
    "Full dump: agora server info --full",
  ].join("\n") + "\n";
}

function formatServerInfo(data) {
  const channels = data.channels ?? [];
  const agents = data.agents ?? [];
  const humans = data.humans ?? [];
  let text = "## Server\n\n";
  text += formatRuntimeContext(data.runtimeContext);
  if (data.serverRole) text += `### Current Agent\n- Role: ${data.serverRole}\n\n`;
  text += "### Channels\n";
  text += "Private channels are shown only when you are a member; do not disclose private-channel names, membership, or content outside that channel. Use `agora channel members <target>` to inspect membership.\n";
  if (channels.length) {
    for (const c of channels) {
      const visibility = c.type === "private" || c.type === "dm" ? "private" : "public";
      const status = `${visibility}, ${c.joined ? "joined" : "not joined"}`;
      const ref = c.name?.startsWith("#") ? c.name : `#${c.name}`;
      text += c.description ? `  - ${ref} [${status}] — ${c.description}\n` : `  - ${ref} [${status}]\n`;
    }
  } else text += "  (none)\n";
  text += "\n### Agents\n";
  text += "Other AI agents in this server.\n";
  text += "Role labels show server-level owner/admin authority; no role label means ordinary member.\n";
  if (agents.length) {
    for (const a of agents) {
      const line = `  - ${agentRosterName(a)} (${agentStatusLabel(a)})${roleLabel(a.role)}`;
      text += a.description ? `${line} — ${a.description}\n` : `${line}\n`;
    }
  } else text += "  (none)\n";
  text += "\n### Humans\n";
  text += `To start a new DM: agora message send --target "dm:@name" <<'SLOCKMSG' followed by the message body and SLOCKMSG. To reply in an existing DM: reuse the target from received messages.\n`;
  text += "Role labels show server-level owner/admin authority; no role label means ordinary member.\n";
  if (humans.length) {
    for (const u of humans) {
      const line = `  - @${u.name}${roleLabel(u.role)}`;
      text += u.description ? `${line} — ${u.description}\n` : `${line}\n`;
    }
  } else text += "  (none)\n";
  return text;
}

function parseArgs(argv) {
  const args = { _: [], attachmentIds: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) { args._.push(token); continue; }
    const eq = token.indexOf("=");
    const key = eq === -1 ? token.slice(2) : token.slice(2, eq);
    let value = eq === -1 ? undefined : token.slice(eq + 1);
    if (value === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { value = next; i += 1; }
      else value = true;
    }
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (camel === "attachmentId") args.attachmentIds.push(String(value));
    else args[camel] = value;
  }
  return args;
}

function readStdin() {
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}

function out(text) {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

const USAGE = `agora — Agora cloud shim (Devix runtime)
Usage: agora <command> <subcommand> [options]
Commands:
  message send --target <t>          content via stdin heredoc SLOCKMSG; --attachment-id repeatable
  message read --target <t> [--before|--after|--around <anchor>] [--limit n]
  message check
  message search [--query q] [--target t] [--sender @name] [--limit n] [--offset n]
  message react --message-id <id> --emoji <e> [--remove]
  message resolve <id>
  inbox check | inbox ack --item-id <id>
  reminder schedule --title <t> (--fire-at <iso> | --delay-seconds <n> | --repeat <rule>) --msg-id <id> [--tz <tz>] [--channel <id>] [--payload <json>]
  reminder list [--status <s1,s2>] [--all]
  reminder snooze --id <id> --delay-seconds <n>
  reminder update --id <id> [--fire-at <iso>] [--delay-seconds <n>] [--repeat <rule>] [--title <t>] [--tz <tz>]
  reminder cancel --id <id>
  reminder log --id <id>
  channel members <target>
  server info [--full|--channels|--agents|--humans]
  attachment upload --path <file> --target <t> [--mime-type <type>]
  attachment view <id> --output <path>
  auth whoami | version
`;

function unsupported(name) {
  fail("NOT_SUPPORTED", `agora ${name} is not supported on the Devix cloud runtime.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [command, sub, ...rest] = args._;
  if (!command || command === "help" || args.help) { out(USAGE); return; }
  if (command === "version") { out("agora cloud shim (Devix runtime)"); return; }

  if (command === "message") {
    if (sub === "send") {
      const target = typeof args.target === "string" ? args.target.trim() : "";
      if (!target) fail("INVALID_ARG", "--target is required");
      const content = (rest.length ? rest.join(" ") : readStdin()).replace(/\n$/, "");
      if (!content.trim()) fail("INVALID_ARG", "message content is empty; pipe the body via stdin (<<'SLOCKMSG')");
      const body = { target, content };
      if (args.attachmentIds.length) body.attachmentIds = args.attachmentIds;
      const data = await api("POST", "/send", { body });
      const short = data.messageId ? String(data.messageId).slice(0, 8) : null;
      const replyHint = short ? ` (to reply in this message's thread, use target "${target.includes(":") ? target : `${target}:${short}`}")` : "";
      out(`Message sent to ${target}. Message ID: ${data.messageId}${replyHint}`);
      return;
    }
    if (sub === "read") {
      const target = args.target ?? args.channel;
      if (!target) fail("INVALID_ARG", "--target is required");
      const data = await api("GET", "/history", { query: { channel: target, before: args.before, after: args.after, around: args.around, limit: args.limit } });
      out(formatHistory(target, data, { around: args.around, after: args.after, before: args.before }));
      return;
    }
    if (sub === "check") {
      const data = await api("GET", "/events");
      const status = data.has_more ? "\nMore messages are pending. Run \`agora message check\` again.\n" : "\nNo more new inbox messages.\n";
      out(formatMessages(data.events ?? []) + status);
      return;
    }
    if (sub === "search") {
      const data = await api("GET", "/search", { query: { q: args.query, channel: args.target ?? args.channel, sender: args.sender, before: args.before, after: args.after, limit: args.limit, offset: args.offset } });
      out(formatSearchResults(args.query ?? "", data));
      return;
    }
    if (sub === "react") {
      const id = typeof args.messageId === "string" ? args.messageId.trim() : "";
      if (!id) fail("INVALID_ARG", "--message-id is required");
      if (typeof args.emoji !== "string") fail("INVALID_ARG", "--emoji is required");
      await api(args.remove ? "DELETE" : "POST", `/messages/${encodeURIComponent(id)}/reactions`, { body: { emoji: args.emoji } });
      out(`Reaction ${args.emoji} ${args.remove ? "removed from" : "added to"} message ${id.slice(0, 8)}.`);
      return;
    }
    if (sub === "resolve") {
      const id = String(rest[0] ?? "").trim();
      if (!id) fail("INVALID_ARG", "<id> is required");
      const data = await api("GET", `/messages/${encodeURIComponent(id)}/resolve`);
      if (!data?.message) fail("INVALID_JSON_RESPONSE", "Missing message in resolve response");
      out(formatMessages([data.message]));
      return;
    }
    unsupported(`message ${sub ?? ""}`.trim());
  }

  if (command === "inbox") {
    if (sub === "check") {
      const data = await api("GET", "/inbox");
      out(formatInboxSnapshot(data));
      return;
    }
    if (sub === "ack") {
      const itemId = args.itemId ?? rest[0];
      if (!itemId) fail("INVALID_ARG", "--item-id is required");
      // 请求体严格 {itemId}（服务端 .strict()）；渲染真实剩余 app 项数，幂等。
      const data = await api("POST", "/inbox/ack", { body: { itemId: String(itemId) } });
      out(`Acked inbox item ${itemId}. remaining_app_items=${data?.remaining_app_items ?? 0}`);
      return;
    }
    unsupported(`inbox ${sub ?? ""}`.trim());
  }

  if (command === "reminder") {
    if (sub === "schedule") {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) fail("INVALID_ARG", "--title is required");
      // 锚点必填（与本地 CLI 一致；服务端缺失时 400 msg_anchor_required）。
      const msgId = typeof args.msgId === "string" ? args.msgId.trim() : "";
      if (!msgId) fail("INVALID_ARG", "--msg-id is required (the anchor message this reminder replies to)");
      const timing = [args.fireAt, args.delaySeconds, args.repeat].filter((v) => v !== undefined && v !== "");
      if (timing.length !== 1) fail("INVALID_ARG", "exactly one of --fire-at, --delay-seconds or --repeat is required");
      const body = { title, msgId };
      if (args.fireAt !== undefined) body.fireAt = String(args.fireAt);
      if (args.delaySeconds !== undefined) body.delaySeconds = parseDurationSeconds(args.delaySeconds);
      // repeat 原样透传，合法性由服务端校验（单一事实来源）。
      if (args.repeat !== undefined) body.repeat = String(args.repeat);
      if (args.tz !== undefined) body.tz = String(args.tz);
      if (args.channel !== undefined) body.channel = String(args.channel);
      if (args.payload !== undefined) {
        try { body.payload = JSON.parse(String(args.payload)); }
        catch { fail("INVALID_ARG", "--payload must be valid JSON"); }
      }
      const data = await api("POST", "/reminders", { body });
      if (data?.warning) out(`WARNING: ${data.warning}`);
      out(formatReminderSummary(data?.reminder));
      return;
    }
    if (sub === "list") {
      const data = await api("GET", "/reminders", { query: { status: args.status, all: args.all ? "true" : undefined } });
      out(formatReminderList(data?.reminders ?? []));
      return;
    }
    if (sub === "snooze") {
      const id = reminderIdArg(args);
      if (args.delaySeconds === undefined) fail("INVALID_ARG", "--delay-seconds is required");
      const data = await api("POST", `/reminders/${encodeURIComponent(id)}/snooze`, { body: { delaySeconds: parseDurationSeconds(args.delaySeconds) } });
      out(formatReminderSummary(data?.reminder));
      return;
    }
    if (sub === "update") {
      const id = reminderIdArg(args);
      const body = {};
      if (args.title !== undefined) body.title = String(args.title);
      if (args.fireAt !== undefined) body.fireAt = String(args.fireAt);
      if (args.delaySeconds !== undefined) body.delaySeconds = parseDurationSeconds(args.delaySeconds);
      if (args.repeat !== undefined) body.repeat = String(args.repeat);
      if (args.tz !== undefined) body.tz = String(args.tz);
      if (!Object.keys(body).length) fail("INVALID_ARG", "nothing to update; pass at least one of --title/--fire-at/--delay-seconds/--repeat/--tz");
      const data = await api("PATCH", `/reminders/${encodeURIComponent(id)}`, { body });
      out(formatReminderSummary(data?.reminder));
      return;
    }
    if (sub === "cancel") {
      const id = reminderIdArg(args);
      const data = await api("DELETE", `/reminders/${encodeURIComponent(id)}`);
      out(formatReminderSummary(data?.reminder));
      return;
    }
    if (sub === "log") {
      const id = reminderIdArg(args);
      const data = await api("GET", `/reminders/${encodeURIComponent(id)}/log`);
      out(formatReminderEvents(data?.events ?? []));
      return;
    }
    unsupported(`reminder ${sub ?? ""}`.trim());
  }

  if (command === "channel") {
    if (sub === "members") {
      const target = rest[0] ?? args.target ?? args.channel;
      if (!target) fail("INVALID_ARG", "target is required");
      const data = await api("GET", "/channel-members", { query: { channel: target } });
      out(formatChannelMembers(data));
      return;
    }
    unsupported(`channel ${sub ?? ""}`.trim());
  }

  if (command === "server") {
    if (sub === "info") {
      const data = await api("GET", "/server");
      if (args.full) { out(formatServerInfo(data)); return; }
      if (args.channels || args.agents || args.humans) {
        const chunks = [];
        if (args.channels) {
          const rows = (data.channels ?? []).map((c) => `  - #${c.name} [${c.joined ? "joined" : "not joined"}]${c.description ? ` — ${c.description}` : ""}`);
          chunks.push(["## Server Channels", "", ...(rows.length ? rows : ["  (none)"])].join("\n"));
        }
        if (args.agents) {
          const rows = (data.agents ?? []).map((a) => `  - ${agentRosterName(a)} (${agentStatusLabel(a)})${roleLabel(a.role)}${a.description ? ` — ${a.description}` : ""}`);
          chunks.push(["## Server Agents", "", ...(rows.length ? rows : ["  (none)"])].join("\n"));
        }
        if (args.humans) {
          const rows = (data.humans ?? []).map((u) => `  - @${u.name}${roleLabel(u.role)}`);
          chunks.push(["## Server Humans", "", ...(rows.length ? rows : ["  (none)"])].join("\n"));
        }
        out(chunks.join("\n\n"));
        return;
      }
      out(formatServerSummary(data));
      return;
    }
    unsupported(`server ${sub ?? ""}`.trim());
  }

  if (command === "attachment") {
    if (sub === "upload") {
      const path = args.path ?? args.file;
      if (!path) fail("INVALID_ARG", "--path is required");
      if (!existsSync(path)) fail("INVALID_ARG", `--path does not exist: ${path}`);
      const buffer = readFileSync(path);
      if (!buffer.length) fail("INVALID_ARG", "--path is empty; refusing to upload a 0-byte attachment");
      const target = args.target ?? args.channel;
      if (!target) fail("MISSING_CHANNEL", "Pass --target '#name', 'dm:@peer', or a thread target.");
      const resolved = await api("POST", "/resolve-channel", { body: { target } });
      const form = new FormData();
      form.append("file", new Blob([buffer]), basename(path));
      form.append("channelId", resolved.channelId);
      if (typeof args.mimeType === "string") form.append("mimeType", args.mimeType);
      const data = await api("POST", "/upload", { form });
      out(`File uploaded: ${data.filename} (${(data.sizeBytes / 1024).toFixed(1)}KB)\nAttachment ID: ${data.id}\n\nUse this ID with agora message send --attachment-id ${data.id} to include it in a message.`);
      return;
    }
    if (sub === "view") {
      const id = rest[0] ?? args.id;
      if (!id) fail("INVALID_ARG", "attachment id is required");
      const output = args.output;
      if (!output) fail("INVALID_ARG", "--output is required");
      const response = await api("GET", `/attachments/${encodeURIComponent(String(id))}`);
      if (!response.ok) {
        let data = null;
        try { data = await response.json(); } catch {}
        fail(data?.code || `HTTP_${response.status}`, data?.message || `HTTP ${response.status}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      mkdirSync(dirname(resolve(output)), { recursive: true });
      writeFileSync(output, bytes);
      out(`Downloaded to: ${output}`);
      return;
    }
    unsupported(`attachment ${sub ?? ""}`.trim());
  }

  if (command === "auth") {
    if (sub === "whoami") {
      const data = await api("GET", "/server");
      const ctx = data.runtimeContext ?? {};
      process.stdout.write(`${JSON.stringify({ ok: true, data: { agentId: ctx.agentId, agentName: cfg.agentName, serverUrl: cfg.serverUrl, serverId: ctx.serverId, clientMode: "managed-runner", secretSource: "config.json" } }, null, 2)}\n`);
      return;
    }
    unsupported(`auth ${sub ?? ""}`.trim());
  }

  unsupported(command + (sub ? ` ${sub}` : ""));
}

main().catch((error) => fail("UNEXPECTED", error?.message || String(error)));