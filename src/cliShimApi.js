// CLI shim 下载端点（FAM-2 沙箱自举，见 DOC/FAM平台A2A接入设计方案.md 第 5 节）。
// Devix 有 files/upload API 可由 server 推文件；FAM A2A 只收文本，沙箱只能
// 自己 curl 拉取。本端点把 cloudCliShim.js 的同一份三文件产物以 HTTP 暴露：
//   GET /internal/cli-shim/:agentName            → 清单 JSON（文件名 + serverUrl）
//   GET /internal/cli-shim/:agentName/:file      → 单文件原始内容
// 鉴权：必须携带该 agent 自己的 credential_key（Authorization: Bearer 或
// ?token=，后者供沙箱 curl 便利）。config.json 含凭证，绝不走 X-Agent-Id
// 免密通道；token 与 agent 不匹配一律 401，agent 不存在 404。
import { buildShimFiles } from "./cloudCliShim.js";
import { json } from "./http.js";
import { bearer, getMemberByName } from "./members.js";

const CONTENT_TYPES = {
  agora: "application/x-sh; charset=utf-8",
  "agora-shim.mjs": "text/javascript; charset=utf-8",
  "config.json": "application/json; charset=utf-8",
};

function httpError(status, code, message) {
  const error = new Error(message);
  error.statusCode = status;
  error.code = code;
  return error;
}

export function createCliShimApi({ db, publicUrl }) {
  return async function handleCliShimApi(req, res, url) {
    const prefix = "/internal/cli-shim/";
    if (!url.pathname.startsWith(prefix)) return false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      throw httpError(405, "method_not_allowed", "GET only");
    }
    const rest = url.pathname.slice(prefix.length);
    const slash = rest.indexOf("/");
    const agentName = decodeURIComponent(slash === -1 ? rest : rest.slice(0, slash));
    const file = slash === -1 ? null : decodeURIComponent(rest.slice(slash + 1));
    if (!agentName) throw httpError(404, "agent_not_found", "agent name required");
    // 多租户下不同用户可创建同名 Agent：先按 credential_key 唯一定位本人，
    // 再校验 URL 名字匹配。拿到别人的名字也下载不到别人的 config。
    const token = bearer(req) || url.searchParams.get("token");
    const agent = token
      ? db.prepare(
        "SELECT * FROM member WHERE credential_key = ? AND kind = 'agent' AND deleted_at IS NULL",
      ).get(token)
      : null;
    if (!agent) {
      const named = getMemberByName(db, agentName);
      if (!named || named.kind !== "agent") {
        throw httpError(404, "agent_not_found", `agent ${agentName} not found`);
      }
      throw httpError(401, "unauthorized", "agent credential_key required (Bearer or ?token=)");
    }
    if (agent.name !== agentName) {
      throw httpError(404, "agent_not_found", `agent ${agentName} not found`);
    }
    const files = buildShimFiles({
      serverUrl: publicUrl,
      credentialKey: agent.credential_key,
      agentName: agent.name,
      displayName: agent.display_name,
    });
    if (file === null) {
      json(res, 200, {
        agent: agent.name,
        serverUrl: publicUrl,
        files: Object.keys(files),
        bootstrap: "curl -fsS -o <file> '<base>/internal/cli-shim/<agent>/<file>?token=<credential_key>' && chmod +x agora",
      });
      return true;
    }
    if (!(file in files)) {
      throw httpError(404, "shim_file_not_found", `unknown shim file ${file}`);
    }
    const content = files[file];
    res.writeHead(200, {
      "Content-Type": CONTENT_TYPES[file],
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(content),
    });
    res.end(req.method === "HEAD" ? undefined : content);
    return true;
  };
}