import crypto from "node:crypto";

export function uuid() {
  return crypto.randomUUID();
}

export function shortId(id) {
  return crypto.createHash("sha256").update(id).digest("hex").slice(0, 8);
}

export function parseTarget(raw) {
  const target = String(raw || "").trim();
  if (!target) return null;
  if (target.startsWith("dm:@")) {
    const rest = target.slice("dm:@".length);
    // DM 频道名形如 dm:<uuid>:<uuid>；可选 :short 后缀表示该 DM 下的线程。
    const dmChannelMatch = rest.match(/^dm:([0-9a-fA-F-]{36}):([0-9a-fA-F-]{36})(?::([0-9a-fA-F]{6,16}))?$/i);
    if (dmChannelMatch) {
      const name = `dm:${dmChannelMatch[1]}:${dmChannelMatch[2]}`;
      if (dmChannelMatch[3]) return { kind: "thread", name, shortId: dmChannelMatch[3].toLowerCase() };
      return { kind: "channel", name };
    }
    if (rest) return { kind: "dm", name: rest };
  }
  if (target.startsWith("@")) return { kind: "dm", name: target.slice(1) };
  const value = target.startsWith("#") ? target.slice(1) : target;
  // 兼容旧格式 #dm:<uuid>:<uuid>:<short>（DM 线程的 # 前缀写法）。
  const dmThreadMatch = value.match(/^(dm:[0-9a-fA-F-]{36}:[0-9a-fA-F-]{36}):([0-9a-fA-F]{6,16})$/i);
  if (dmThreadMatch) return { kind: "thread", name: dmThreadMatch[1], shortId: dmThreadMatch[2].toLowerCase() };
  const match = value.match(/^([^:]+):([0-9a-fA-F]{6,16})$/);
  if (match) return { kind: "thread", name: match[1], shortId: match[2].toLowerCase() };
  return { kind: "channel", name: value };
}

export function formatTarget(channel, parent = null) {
  if (channel.kind === "thread") {
    const parentName = parent?.name || channel.parent_name;
    // DM 下的线程用 dm:@ 前缀，避免 #dm:a:b:short 的歧义写法。
    if (/^dm:[0-9a-fA-F-]{36}:[0-9a-fA-F-]{36}$/i.test(String(parentName || ""))) {
      return `dm:@${parentName}:${channel.short_id}`;
    }
    return `#${parentName}:${channel.short_id}`;
  }
  return `#${channel.name}`;
}

export function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
