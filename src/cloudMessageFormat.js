// Renders delivery envelopes into the same concrete turn text the local
// daemon injects (formatIncomingMessage / formatConcreteMessagesRuntimeInput
// in raft-computer-src), with the cloud CLI name `agora` instead of `raft`.
// Keeping the header contract identical means the vendored prompt's parsing
// conventions ([target=… msg=… time=… type=…]) hold unchanged in the cloud.

const RESPONSE_TARGET_HINT = "Reply in the channel or create/reply in a thread as appropriate; use each message's `target` and `msg` fields to choose the exact target.";

export function messageShortId(messageId) {
  const id = String(messageId || "");
  return id.startsWith("thread-") ? id.slice(7) : id.slice(0, 8);
}

export function computeTarget(channelType, channelName, parentChannelName, parentChannelType) {
  if (channelType === "thread" && parentChannelName) {
    const short = messageShortId(String(channelName ?? ""));
    if (parentChannelType === "dm") return `dm:@${parentChannelName}:${short}`;
    return `#${parentChannelName}:${short}`;
  }
  if (channelType === "dm") return `dm:@${channelName}`;
  return `#${channelName}`;
}

export function toLocalTime(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function preview(content, limit = 160) {
  const text = String(content ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function summarizeToolInput(toolInput) {
  if (toolInput == null) return "";
  if (typeof toolInput === "string") return preview(toolInput);
  try {
    return preview(JSON.stringify(toolInput));
  } catch {
    return "";
  }
}

function formatSenderHandle(message) {
  return message.sender_description
    ? `@${message.sender_name} — ${message.sender_description}`
    : `@${message.sender_name}`;
}

function formatAttachmentSuffix(attachments) {
  if (!attachments?.length) return "";
  const list = attachments.map((attachment) => `${attachment.filename} (id:${attachment.id})`).join(", ");
  return ` [${attachments.length} attachment${attachments.length > 1 ? "s" : ""}: ${list} — use \`agora attachment view --id <attachmentId> --output <path>\` to download]`;
}

export function formatIncomingMessage(message) {
  const target = computeTarget(
    message.channel_type,
    message.channel_name,
    message.parent_channel_name,
    message.parent_channel_type,
  );
  const msgId = message.message_id ? messageShortId(message.message_id) : "-";
  const time = message.timestamp ? toLocalTime(message.timestamp) : "-";
  const senderType = ` type=${message.sender_type}`;
  return `[target=${target} msg=${msgId} time=${time}${senderType}] ${formatSenderHandle(message)}: ${message.content}${formatAttachmentSuffix(message.attachments)}`;
}

export function renderConcreteMessages(messages) {
  const header = messages.length === 1 ? "New message received:" : "New messages received:";
  const body = messages.map(formatIncomingMessage).join("\n");
  return `${header}\n\n${body}\n\nRespond as appropriate. If the message is from a human, acknowledge it in the target before starting long work, and treat human follow-ups as higher priority than your in-flight task. Complete all your work before stopping.\n${RESPONSE_TARGET_HINT}`;
}

export function renderConcreteMessage(message) {
  return renderConcreteMessages([message]);
}