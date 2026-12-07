// 测试专用：为 createApp 实例直接签发 admin 会话（不走 HTTP 登录，
// 同步 setup 也能用）。seedAdmin 由 createApp 返回。
import { createSession, getAccountByUsername } from "../src/auth.js";

export function adminToken(app) {
  const account = getAccountByUsername(app.db, app.seedAdmin.username);
  return createSession(app.db, account.id).token;
}

// 默认补 admin Authorization；调用方已显式带 Authorization（如 agent
// credential_key）时不覆盖。
export function withAdminAuth(token, headers = {}) {
  if (!token || headers.Authorization || headers.authorization) return headers;
  return { Authorization: `Bearer ${token}`, ...headers };
}

// SSE / 下载等走 query token 的场景。
export function withTokenQuery(path, token) {
  if (!token) return path;
  return path + (path.includes("?") ? "&" : "?") + `token=${encodeURIComponent(token)}`;
}