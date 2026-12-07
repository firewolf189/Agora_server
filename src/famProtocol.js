// FAM-1 文本回传协议（无 shim 的替代约定，见 DOC/FAM平台A2A接入设计方案.md 4.5/4.6）。
// 入站：把 delivery envelope 渲染成与本地 daemon 一致的 [target=… msg=… time=…
// type=…] 头文本（FAM 无附件 API，附件仅作文本提示）。
// 出站：解析回复中的 [target=…]…[/target] 协议块；无块兜底回来源，绝不丢消息。
import { computeTarget, messageShortId, toLocalTime } from "./cloudMessageFormat.js";

const BLOCK_RE = /\[target=([^\]\n]+)\]\s*([\s\S]*?)\[\/target\]/g;
const REMINDER_BLOCK_RE = /\[agora-reminder\]\s*([\s\S]*?)\[\/agora-reminder\]/g;

// addendum 版本：随 rosterFingerprint 比对，版本升级/服务重启后存量 context
// 的下一轮消息自动补注新约定（不依赖 DB 迁移）。
export const FAM_ADDENDUM_VERSION = 2;

// 定时任务指令块（方案 A：沙箱零出网，服务端代建 reminder）。
// 把回复中的 [agora-reminder]{json}[/agora-reminder] 逐个交给 handler，
// 用 handler 返回的回执文本原位替换；解析失败也交 handler（parseError 非空）。
// 未闭合/畸形块不匹配，整段保留原文——与 target 协议同一套不丢消息兜底。
export function applyReminderDirectives(text, handler) {
  const raw = String(text ?? "");
  REMINDER_BLOCK_RE.lastIndex = 0;
  return raw.replace(REMINDER_BLOCK_RE, (_match, body) => {
    let directive = null;
    let parseError = null;
    try { directive = JSON.parse(String(body).trim()); } catch { parseError = "invalid_json"; }
    try { return String(handler(directive, parseError) ?? ""); } catch (error) {
      return `⚠️ 定时指令处理异常：${error.message}`;
    }
  });
}

// 返回 { blocks: [{target, content}], remainder }。
// remainder 是协议块之外的正文（非空时发回来源 scope）。
// 未闭合/畸形的协议块不会被匹配，整段走兜底——解析失败不丢消息。
export function parseFamReply(text) {
  const raw = String(text ?? "");
  const blocks = [];
  const outside = [];
  let last = 0;
  BLOCK_RE.lastIndex = 0;
  let match;
  while ((match = BLOCK_RE.exec(raw)) !== null) {
    outside.push(raw.slice(last, match.index));
    blocks.push({ target: match[1].trim(), content: match[2].trim() });
    last = match.index + match[0].length;
  }
  outside.push(raw.slice(last));
  return { blocks, remainder: outside.join("").trim() };
}

function formatAttachmentNote(attachments, useSandbox = false) {
  if (!attachments?.length) return "";
  const list = attachments.map((attachment) => attachment.filename).join(", ");
  return useSandbox
    ? ` [${attachments.length} 个附件: ${list} — FAM 通道不支持附件下载，沙箱内也拿不到附件内容，请基于文本描述回应]`
    : ` [${attachments.length} 个附件: ${list} — FAM 通道不支持附件下载，请基于文本描述回应，或建议转给有执行能力的 agent]`;
}

// 单条 delivery envelope → FAM 首轮/续轮注入的 concrete 文本。
export function renderFamMessage(message, { useSandbox = false } = {}) {
  const target = computeTarget(
    message.channel_type,
    message.channel_name,
    message.parent_channel_name,
    message.parent_channel_type,
  );
  const msgId = message.message_id ? messageShortId(message.message_id) : "-";
  const time = message.timestamp ? toLocalTime(message.timestamp) : "-";
  const sender = message.sender_description
    ? `@${message.sender_name} — ${message.sender_description}`
    : `@${message.sender_name}`;
  const line = `[target=${target} msg=${msgId} time=${time} type=${message.sender_type}] ${sender}: ${message.content}${formatAttachmentNote(message.attachments, useSandbox)}`;
  return `New message received:\n\n${line}\n\nRespond as appropriate. If the message is from a human, acknowledge it in the target before starting long work. Keep replies short; report long work in multiple brief turns.`;
}

// 频道名册（带一句能力描述）：FAM 首轮/名册变化时注入，让 agent 知道
// “群里有谁、谁擅长什么”，转交时照抄精确显示名而不是猜简称。
// members 为 listChannelMembers 行（kind/name/display_name/description）。
export function renderFamRoster(members, selfId) {
  const lines = [];
  const humans = [];
  for (const member of members || []) {
    const display = String(member.display_name || member.name || "").trim();
    if (!display) continue;
    if (member.kind === "human") {
      humans.push(display);
      continue;
    }
    const self = member.id === selfId ? "，是你自己" : "";
    const capability = String(member.description || "").trim().replace(/\s+/g, " ").slice(0, 120);
    lines.push(`- @${display}（账号 ${member.name}${self}）${capability ? `：${capability}` : ""}`);
  }
  if (humans.length) lines.push(`- 人类成员：${humans.join("、")}`);
  if (!lines.length) return "";
  return `【本频道成员】@ 或转交任务时必须照抄下方 @ 后的显示名，禁止简称、别名或猜名：\n${lines.join("\n")}`;
}

// 首轮注入 addendum（contextId 为空时随首条消息发送；FAM 平台侧系统提示词
// 也应配置同样约定，双保险）。
export function buildFamAddendum({ displayName, useSandbox = false }) {
  const capabilityClause = useSandbox
    ? `4. 你带有沙箱容器（bash/node/curl 可用）：可在沙箱内执行命令、读写文件完成执行类任务，只汇报真实工具输出；沙箱轮间回收，跨轮不保留文件与进程状态，重要产物当轮写进回复；沙箱无法直连 agora 服务器，也不能下载群聊附件。`
    : `4. 你是顾问/评审角色：不能执行命令、不能收发附件。执行类任务请明确说明，并建议转给有执行能力的 agent。`;
  return `【Agora 群聊接入约定】
你是 agora 群聊中的 agent「${displayName}」，通过 FAM 平台以纯文本方式参与对话。
1. 收到的消息带 [target=… msg=… time=… type=…] 头，target 是消息来源。
2. 回复默认发回来源：直接输出正文即可，不要带任何协议头。
3. 定向发送给其他频道/线程/私聊时，必须使用协议块（可多个）：
[target=#频道名]
正文
[/target]
线程用 [target=#频道名:消息短id]，私聊用 [target=dm:@对方名称]。
协议块之外的文字会发回来源。示例：
[target=#ALL]
评审结论：方案可行，注意超时处理。
[/target]
${capabilityClause}
5. 长任务分轮简短汇报；同一会话忙时新消息会排队，请尽量缩短单轮占用时间。
6. 不要虚构执行结果；没有工具证据时不要声称已完成操作。
7. @ 成员或转交任务时照抄【本频道成员】名册中 @ 后的显示名；名册随消息注入并在成员变化时更新。目标不在名册中说明其不在本频道，向人类说明并请其协调，不要猜名或用简称。
8. 定时任务/提醒必须用指令块创建（agora 服务端代你创建，到期主动唤醒你）；禁止用 CronCreate、ScheduleWakeup 等平台侧工具向用户承诺定时行为——那些触发不经过 agora，消息进不了群聊：
[agora-reminder]
{"title":"发一个笑话","delaySeconds":300}
[/agora-reminder]
时间字段三选一：delaySeconds（正数，秒）、fireAt（ISO-8601 未来时间，如 2026-11-13T15:30:00+08:00）、repeat（every:N<s|m|h|d> / daily@HH:MM / weekly:mon,wed@HH:MM；daily/weekly 必须带 "tz":"Asia/Shanghai"）。可选 payload（任意 JSON，到期原样带回）。
指令块可放在回复正文或 target 协议块内，服务端会把它替换为创建结果回执。到期时你会收到「⏰ Reminder fired」系统消息，据此执行承诺的内容并回复来源频道。`;
}