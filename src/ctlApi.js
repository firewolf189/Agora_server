import { config } from "./config.js";
import { ensureGeneral, resolveTarget } from "./channels.js";
import { json, parseJson } from "./http.js";
import { getMemberById, resolveMembers } from "./members.js";
import { appendHumanMessage, listMessages } from "./messages.js";

function selectedMembers(db, ref) {
  if (ref === undefined || ref === null || ref === "all") return resolveMembers(db, "all");
  return resolveMembers(db, ref);
}

export function createCtlApi({ db, hub, fanout }) {
  return async function handleCtlApi(req, res, url, rawBody) {
    if (!url.pathname.startsWith("/_ctl/")) return false;
    const body = parseJson(rawBody);

    if (url.pathname === "/_ctl/state" && req.method === "GET") {
      const general = ensureGeneral(db);
      const recent = listMessages(db, general.id, { limit: 15 }).messages;
      json(res, 200, {
        ...hub.snapshot(),
        channel: {
          id: general.id,
          name: general.name,
          seq: Number(general.seq_counter),
          messageCount: Number(db.prepare(
            "SELECT COUNT(*) AS count FROM message WHERE channel_id=?",
          ).get(general.id).count),
        },
        recentMessages: recent.map((message) => ({
          seq: Number(message.seq),
          id: message.id,
          sender: message.sender_name,
          senderType: message.sender_type,
          content: message.content.slice(0, 500),
        })),
      });
      return true;
    }

    if (url.pathname === "/_ctl/start" && (req.method === "POST" || req.method === "GET")) {
      const targets = selectedMembers(db, body.agent);
      json(res, 200, hub.startAgents(targets, body.config || {}));
      return true;
    }

    if (url.pathname === "/_ctl/stop" && (req.method === "POST" || req.method === "GET")) {
      const targets = selectedMembers(db, body.agent);
      json(res, 200, hub.stopAgents(targets));
      return true;
    }

    if (url.pathname === "/_ctl/deliver" && (req.method === "POST" || req.method === "GET")) {
      const human = getMemberById(db, config.humanId);
      const channel = body.target
        ? resolveTarget(db, body.target, { senderId: human.id })
        : ensureGeneral(db);
      if (!channel) {
        json(res, 404, { code: "channel_not_found" });
        return true;
      }
      const { message, duplicate, summary } = appendHumanMessage(db, {
        channel,
        senderId: human.id,
        senderType: "human",
        content: String(body.content ?? "hello"),
        idempotencyKey: body.idempotencyKey || null,
      });
      if (!duplicate && summary) hub.noteMessage(summary);
      const deliveries = duplicate ? [] : await fanout(message);
      json(res, 200, {
        messageSeq: Number(message.seq),
        messageId: message.id,
        fanoutMode: hub.snapshot().fanoutMode,
        fanout: deliveries,
      });
      return true;
    }

    if (url.pathname === "/_ctl/raw" && req.method === "POST") {
      json(res, 200, { sent: hub.broadcast(body) });
      return true;
    }

    json(res, 404, { code: "not_found", path: url.pathname });
    return true;
  };
}
