// FAM 沙箱出网复探（白名单修复后）：让沙箱内 curl A 机，验证 FAM-2 第 0 步。
// 用法：node scripts/fam-egress-probe.mjs [prod|daily] [--no-sandbox] [--deep]
// --deep：区分 MITM 代理劫持 vs 路由黑洞（代理环境变量 / --noproxy 直连 / curl -v / 路由表）。
// 凭证从运行库 agent_cloud_credential 读取（不打印 secret）；日志落 /tmp。
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const env = process.argv[2] === "daily" ? "daily" : "prod";
const useSandbox = process.argv.includes("--no-sandbox") === false;
const host = env === "daily" ? "fin-agent-management.taobao.net" : "fin-agent-management.alibaba-inc.com";
const db = new DatabaseSync(path.join(root, "data/s2-regression-v4-restored.sqlite"), { readOnly: true });
const row = db.prepare(
  "SELECT c.base_url, c.secret, c.user_id, m.model AS agent_code, m.name FROM agent_cloud_credential c JOIN member m ON m.id=c.agent_id WHERE c.runtime='fam' AND c.base_url LIKE ?"
).get(`%${host}%`);
db.close();
if (!row) throw new Error(`no fam credential for ${env}`);
console.log(`[probe] env=${env} agent=${row.name} code=${row.agent_code} base=${row.base_url}`);

const deep = process.argv.includes("--deep");
const text = deep ? [
  "这是一次网络连通性取证任务，请在你的沙箱里用 shell 依次执行下面的命令，",
  "然后把每条命令的完整原始输出（包括报错）逐条贴回来，不要总结、不要省略、不要编造：",
  "1) env | grep -i proxy",
  "2) curl --noproxy '*' -s -m 10 -o /dev/null -w 'direct=%{http_code} time=%{time_total}s\\n' http://11.161.48.120:8787/healthz ; echo EXIT:$?",
  "3) curl -v -m 10 http://11.161.48.120:8787/healthz 2>&1 | head -30",
  "4) ip route ; cat /etc/resolv.conf",
  "最后单独一行输出：PROBE-DONE",
].join("\n") : [
  "这是一次网络连通性取证任务，请在你的沙箱里用 shell 依次执行下面的命令，",
  "然后把每条命令的完整原始输出（包括报错）逐条贴回来，不要总结、不要省略、不要编造：",
  "1) curl -s -m 12 -o /dev/null -w 'healthz=%{http_code} time=%{time_total}s\\n' http://11.161.48.120:8787/healthz",
  "2) curl -s -m 12 http://11.161.48.120:8787/healthz",
  "3) curl -s -m 8 -o /dev/null -w 'port80=%{http_code}\\n' http://11.161.48.120/",
  "4) curl -s -m 12 -o /dev/null -w 'agora=%{http_code}\\n' http://11.161.48.120:8787/agora-shim.mjs",
  "最后单独一行输出：PROBE-DONE",
].join("\n");

const body = {
  jsonrpc: "2.0",
  id: randomUUID(),
  method: "SendStreamingMessage",
  params: { message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text }] } },
};
const logFile = `/tmp/fam-egress-${env}${useSandbox ? "" : "-nosb"}${deep ? "-deep" : ""}.sse.log`;
const startedAt = Date.now();
const response = await fetch(`${row.base_url}/a2a/agents/${encodeURIComponent(row.agent_code)}`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${row.secret}`,
    "X-FAM-User-Id": String(row.user_id),
    "A2A-Version": "1.0",
    ...(useSandbox ? { "X-FAM-Use-Sandbox": "true" } : {}),
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(240_000),
});
console.log(`[probe] http=${response.status} ct=${response.headers.get("content-type")}`);
if (!response.ok) {
  console.log((await response.text()).slice(0, 800));
  process.exit(1);
}
const raw = fs.createWriteStream(logFile);
let contextId = null;
let taskId = null;
let finalState = null;
const chunks = [];
const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of response.body) {
  raw.write(chunk);
  buffer += decoder.decode(chunk, { stream: true });
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line.startsWith("data: ")) continue;
    let event;
    try { event = JSON.parse(line.slice(6)); } catch { continue; }
    const result = event.result || {};
    if (result.task?.contextId) contextId = result.task.contextId;
    if (result.task?.id) taskId = result.task.id;
    if (result.statusUpdate) {
      finalState = result.statusUpdate.status?.state || finalState;
      console.log(`[probe] +${((Date.now() - startedAt) / 1000).toFixed(1)}s state=${finalState}`);
    }
    for (const part of result.artifactUpdate?.artifact?.parts || []) {
      if (part.text) chunks.push(part.text);
    }
  }
}
raw.end();
console.log(`[probe] final=${finalState} taskId=${taskId} contextId=${contextId} elapsed=${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
console.log("===== ARTIFACT TEXT =====");
console.log(chunks.join(""));
console.log(`===== raw log: ${logFile} =====`);