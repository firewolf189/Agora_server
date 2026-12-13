// Agent 头像预设：仅允许 web/public/avatars/ 下的白名单静态资源（220×220），
// 默认 agora_logo2。人类头像不走此白名单。
export const DEFAULT_AGENT_AVATAR_URL = "/app/avatars/agora_logo2.png";

// 运行时品牌头像：与「创建/编辑 Agent」下拉同一套 runtime svg
// （web/public/avatars/，LobeHub/原创矢量）。同时开放给 Agent 与群聊头像备选。
export const RUNTIME_AVATAR_PRESETS = [
  "/app/avatars/antigravity.svg",
  "/app/avatars/builtin.svg",
  "/app/avatars/claude.svg",
  "/app/avatars/copilot.svg",
  "/app/avatars/cursor.svg",
  "/app/avatars/gemini.svg",
  "/app/avatars/grok.svg",
  "/app/avatars/kimi.svg",
  "/app/avatars/opencode.svg",
  "/app/avatars/pi.svg",
  "/app/avatars/qoder.svg",
];

export const AGENT_AVATAR_PRESETS = [
  DEFAULT_AGENT_AVATAR_URL,
  "/app/avatars/avada_b1.png",
  "/app/avatars/avada_b2.png",
  "/app/avatars/avada_b3.png",
  "/app/avatars/avada_g1.png",
  ...RUNTIME_AVATAR_PRESETS,
];

// 用户上传头像的 URL 形态（avatarStorage 落盘 key 的公开读路径）。
export const UPLOADED_AVATAR_RE = /^\/api\/avatars\/[a-f0-9]{32}\.(png|jpg|webp)$/;

// 频道头像预设：默认 logo + 群专属 avada_qun 系列（220×220）。
export const CHANNEL_AVATAR_PRESETS = [
  DEFAULT_AGENT_AVATAR_URL,
  "/app/avatars/avada_qun1.png",
  "/app/avatars/avada_qun2.png",
  "/app/avatars/avada_qun3.png",
  "/app/avatars/avada_qun4.png",
];

// null/空串回落默认；预设白名单 ∪ 上传 URL 之外报 400。
// undefined（字段缺省=不动）由调用方处理。
export function agentAvatarValue(value) {
  if (value == null || value === "") return DEFAULT_AGENT_AVATAR_URL;
  const url = typeof value === "string" ? value.trim() : "";
  if (!AGENT_AVATAR_PRESETS.includes(url) && !UPLOADED_AVATAR_RE.test(url)) {
    const error = new Error("avatarUrl must be a preset or uploaded avatar");
    error.statusCode = 400;
    error.code = "invalid_avatar";
    throw error;
  }
  return url;
}

// 频道头像：空值回落 null（显示层兜底默认 logo）；频道预设 ∪ Agent 预设
// （存量兼容）∪ 上传 URL 之外报 400。
export function channelAvatarValue(value) {
  if (value == null || value === "") return null;
  const url = typeof value === "string" ? value.trim() : "";
  if (!CHANNEL_AVATAR_PRESETS.includes(url) && !AGENT_AVATAR_PRESETS.includes(url)
    && !UPLOADED_AVATAR_RE.test(url)) {
    const error = new Error("avatarUrl must be a preset or uploaded avatar");
    error.statusCode = 400;
    error.code = "invalid_avatar";
    throw error;
  }
  return url;
}

// 人类用户头像：与 Agent 共用同一份预设白名单 + 上传 URL。空值回落 null（前端
// Avatar 组件在无头像时显示首字母，与原行为一致）。用于 PATCH /api/auth/avatar。
export function humanAvatarValue(value) {
  if (value == null || value === "") return null;
  const url = typeof value === "string" ? value.trim() : "";
  if (!AGENT_AVATAR_PRESETS.includes(url) && !UPLOADED_AVATAR_RE.test(url)) {
    const error = new Error("avatarUrl must be a preset or uploaded avatar");
    error.statusCode = 400;
    error.code = "invalid_avatar";
    throw error;
  }
  return url;
}