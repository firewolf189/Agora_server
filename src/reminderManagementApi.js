import { config } from "./config.js";
import { json, parseJson } from "./http.js";
import { getMemberById, listMembers } from "./members.js";
import {
  cancelReminder,
  countRemindersForAgents,
  listReminderEvents,
  listReminders,
  listRemindersForAgents,
  snoozeReminder,
} from "./reminders.js";

// Web 管理入口（B 档）：人类观察自己名下 agent 的提醒并止损（cancel/snooze）。
// 两级校验：agent 归属（creator 本人或 admin，否则 404 不泄露存在性）→
// reminder 归属（领域层 requireOwnedReminder，跨 agent 一律 404）。
// 不提供创建/修改：提醒的语义主体仍是 agent，人类只做观察与止损。
export function createReminderManagementApi({ db }) {
  return async function handleReminderManagement(req, res, url, rawBody) {
    const aggregateMatch = url.pathname === "/api/reminders";
    if (aggregateMatch && req.method !== "GET") return false;
    const listMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/reminders$/);
    const itemMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/reminders\/([^/]+)(?:\/(log|snooze))?$/);
    if (!aggregateMatch && !listMatch && !itemMatch) return false;
    if (listMatch && req.method !== "GET") return false;
    const action = itemMatch ? itemMatch[3] || "cancel" : null;
    if (action === "log" && req.method !== "GET") return false;
    if (action === "snooze" && req.method !== "POST") return false;
    if (action === "cancel" && req.method !== "DELETE") return false;

    const humanId = req.ctx?.humanId || config.humanId;
    // 分页：默认每页 20，上限 100；page 从 1 起。响应带 total/page/pageSize。
    const pageSize = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "20", 10) || 20));
    const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
    const pageOptions = { limit: pageSize, offset: (page - 1) * pageSize };
    // 一级聚合页：当前用户名下所有 agent 的提醒汇总（admin 看全部），
    // 可选 agentId 过滤；不可见的 agentId 一律 404 不泄露存在性。
    if (aggregateMatch) {
      const isAdmin = req.ctx?.role === "admin";
      const agents = listMembers(db, "agent", isAdmin ? undefined : humanId);
      const agentFilter = url.searchParams.get("agentId");
      let visible = agents;
      if (agentFilter) {
        visible = agents.filter((agent) => agent.id === agentFilter);
        if (!visible.length) {
          json(res, 404, { code: "agent_not_found" });
          return true;
        }
      }
      const all = ["true", "1"].includes(url.searchParams.get("all"));
      const filterOptions = { status: url.searchParams.get("status"), all };
      const agentIds = visible.map((agent) => agent.id);
      const total = countRemindersForAgents(db, agentIds, filterOptions);
      const reminders = listRemindersForAgents(db, agentIds, { ...filterOptions, ...pageOptions });
      const names = new Map(visible.map((agent) => [agent.id, agent.display_name || agent.name]));
      json(res, 200, {
        reminders: reminders.map((reminder) => ({
          ...reminder,
          agentName: names.get(reminder.ownerAgentId) || null,
        })),
        total,
        page,
        pageSize,
      });
      return true;
    }
    const agentId = decodeURIComponent((listMatch || itemMatch)[1]);
    const member = getMemberById(db, agentId);
    if (member?.kind !== "agent" || (member.creator_id !== humanId && req.ctx?.role !== "admin")) {
      json(res, 404, { code: "agent_not_found" });
      return true;
    }
    // 事件留痕：actorType='human'，agent 侧 reminder log 可见谁动了它的提醒。
    const actor = { type: "human", id: humanId, via: "web" };

    if (listMatch) {
      const all = ["true", "1"].includes(url.searchParams.get("all"));
      const filterOptions = { status: url.searchParams.get("status"), all };
      const total = countRemindersForAgents(db, [member.id], filterOptions);
      const reminders = listReminders(db, member, { ...filterOptions, ...pageOptions });
      json(res, 200, { reminders, total, page, pageSize });
      return true;
    }
    const reminderId = decodeURIComponent(itemMatch[2]);
    if (action === "log") {
      json(res, 200, { events: listReminderEvents(db, member, reminderId) });
      return true;
    }
    if (action === "snooze") {
      const body = parseJson(rawBody);
      json(res, 200, snoozeReminder(db, member, reminderId, body?.delaySeconds, { actor }));
      return true;
    }
    json(res, 200, cancelReminder(db, member, reminderId, { actor }));
    return true;
  };
}