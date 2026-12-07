// 解析 FAM SSE 原始日志：打印状态帧与 artifact 文本。用法：node parse-sse.mjs <log>
import fs from "node:fs";
const file = process.argv[2];
for (const line of fs.readFileSync(file, "utf8").split("\n")) {
  if (line.startsWith("data: ") === false) continue;
  let event;
  try { event = JSON.parse(line.slice(6)); } catch { continue; }
  const r = event.result || {};
  if (r.statusUpdate) console.log("STATUS:", JSON.stringify(r.statusUpdate).slice(0, 1500));
  if (r.task) console.log("TASK:", JSON.stringify(r.task).slice(0, 600));
  for (const part of r.artifactUpdate?.artifact?.parts || []) {
    if (part.text) console.log("ARTIFACT:", part.text);
  }
  if (event.error) console.log("ERROR:", JSON.stringify(event.error));
}