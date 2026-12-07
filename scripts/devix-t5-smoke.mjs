// t5 smoke: run the uploaded shim runtime against a real createApp server.
// NOTE: async spawn is mandatory — spawnSync would block the parent event
// loop and the in-process HTTP server could never answer the shim's fetch.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/index.js";
import { now } from "../src/db.js";
import { config } from "../src/config.js";
import { GENERAL_CHANNEL_ID, syncGeneralMembers } from "../src/channels.js";

const here = dirname(fileURLToPath(import.meta.url));
const RUNTIME = join(here, "..", "src", "cloudCliShimRuntime.mjs");
const dir = mkdtempSync(join(tmpdir(), "agora-shim-"));
const app = createApp({ dbPath: join(dir, "t.sqlite"), attachmentDir: join(dir, "att") });
const db = app.db;
db.prepare(
  `INSERT INTO member (id,server_id,kind,name,display_name,computer_id,runtime,credential_key,created_at)
   VALUES ('cloudy',?,'agent','cloudy','Cloudy','cloud-test','cloudagent','sk_shim_test',?)`,
).run(config.serverId, now());
db.prepare(
  `INSERT INTO member (id,server_id,kind,name,created_at) VALUES ('chen',?,'human','chen',?)`,
).run(config.serverId, now());
syncGeneralMembers(db);
await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
const port = app.server.address().port;
writeFileSync(join(dir, "config.json"), JSON.stringify({
  serverUrl: `http://127.0.0.1:${port}`, credentialKey: "sk_shim_test", agentName: "cloudy", displayName: "Cloudy",
}));

function run(args, { input, fail: expectFail = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [RUNTIME, ...args], {
      cwd: dir, env: { ...process.env, AGORA_CONFIG: join(dir, "config.json") },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      if (expectFail) assert.equal(status, 1, `${args.join(" ")} should fail`);
      else assert.equal(status, 0, `${args.join(" ")} failed: ${stderr}`);
      resolve({ status, stdout, stderr });
    });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

console.error("[step] basics");
assert.match((await run(["version"])).stdout, /agora cloud shim/);
const full = (await run(["server", "info", "--full"])).stdout;
assert.match(full, /## Server/);
assert.match(full, /### Current Runtime/);
assert.match(full, /@Cloudy \(account: cloudy\)/);
assert.match((await run(["server", "info"])).stdout, /Channels: \d+ visible/);
const whoami = JSON.parse((await run(["auth", "whoami"])).stdout);
assert.equal(whoami.ok, true);
assert.equal(whoami.data.agentId, "cloudy");

console.error("[step] send/read/resolve/react/search");
const sent = (await run(["message", "send", "--target", "#ALL"], { input: "hello from shim\n" })).stdout;
assert.match(sent, /Message sent to #ALL\. Message ID: /);
assert.match(sent, /to reply in this message's thread, use target "#ALL:[0-9a-f]{8}"/);
const messageId = sent.match(/Message ID: ([0-9a-f-]+)/)[1];
const history = (await run(["message", "read", "--target", "#ALL"])).stdout;
assert.match(history, /Read window: \d+ returned, seq /);
assert.match(history, /hello from shim/);
assert.match(history, /End of window: /);
assert.match((await run(["message", "resolve", messageId])).stdout, /\[target=#ALL msg=/);
assert.match((await run(["message", "react", "--message-id", messageId, "--emoji", "👍"])).stdout, /Reaction 👍 added to message/);
const search = (await run(["message", "search", "--query", "hello"])).stdout;
assert.match(search, /Search results for: "hello"/);
assert.match(search, /<result ref="msg:/);
assert.match(search, /<match>hello<\/match>/);
assert.match((await run(["channel", "members", "#ALL"])).stdout, /## Channel Members/);

console.error("[step] inbox");
assert.match((await run(["inbox", "check"])).stdout, /Inbox: empty/);
assert.match((await run(["message", "check"])).stdout, /No new inbox messages\.\nNo more new inbox messages\./);
db.prepare(
  `INSERT INTO message (id,channel_id,seq,sender_id,sender_type,content,created_at)
   VALUES ('m-h1',?,9001,'chen','human','ping from human',?)`,
).run(GENERAL_CHANNEL_ID, now());
db.prepare(
  `INSERT INTO delivery (id,message_id,agent_id,seq,state,inbox_state,attempts,created_at,updated_at)
   VALUES ('d-h1','m-h1','cloudy',1,'pending','pending',0,?,?)`,
).run(now(), now());
app.hub.replayCloudAgent("cloudy");
const peek = (await run(["inbox", "check"])).stdout;
assert.match(peek, /Inbox: 1 pending target/);
assert.match(peek, /pending: 1 message · first msg=/);
const drained = (await run(["message", "check"])).stdout;
assert.match(drained, /\[target=#ALL msg=.*type=human\] @chen: ping from human/);
assert.match((await run(["inbox", "check"])).stdout, /Inbox: empty/);
assert.match((await run(["inbox", "ack", "--item-id", "x1"])).stdout, /Acked inbox item x1/);

console.error("[step] attachments");
const filePath = join(dir, "note.txt");
writeFileSync(filePath, "attachment body");
const uploaded = (await run(["attachment", "upload", "--path", filePath, "--target", "#ALL"])).stdout;
assert.match(uploaded, /File uploaded: note\.txt/);
const attachmentId = uploaded.match(/Attachment ID: ([0-9a-f-]+)/)[1];
const outPath = join(dir, "dl", "note.txt");
assert.match((await run(["attachment", "view", attachmentId, "--output", outPath])).stdout, /Downloaded to: /);
assert.equal(readFileSync(outPath, "utf8"), "attachment body");
await run(["message", "send", "--target", "#ALL", "--attachment-id", attachmentId], { input: "with file\n" });
assert.match((await run(["message", "read", "--target", "#ALL"])).stdout, /\[1 attachment: note\.txt \(id:/);

console.error("[step] unsupported");
const task = await run(["task", "list"], { fail: true });
assert.match(task.stderr, /not supported on the Devix cloud runtime/);
assert.match((await run(["channel", "join", "--target", "#ALL"], { fail: true })).stderr, /NOT_SUPPORTED/);

await app.close();
console.log("T5_SMOKE_OK");