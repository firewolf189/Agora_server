// t4 smoke: cloud transport lifecycle through the outer daemonHub wrapper.
import assert from "node:assert/strict";
import { openDatabase, now } from "../src/db.js";
import { createDaemonHub } from "../src/daemonHub.js";
import { ensureCloudComputer } from "../src/computers.js";
import { config } from "../src/config.js";

const db = openDatabase({ path: ":memory:" });
ensureCloudComputer(db);
db.prepare(
  `INSERT INTO member (id,server_id,kind,name,computer_id,runtime,credential_key,created_at)
   VALUES ('a1',?,'agent','cloudy',?,'cloudagent','sk_test',?)`,
).run(config.serverId, config.cloudComputerId, now());
const member = db.prepare("SELECT * FROM member WHERE id='a1'").get();

const frames = [];
let mode = "ok";
const fakeRunner = {
  computerId: config.cloudComputerId,
  startTimeoutMs: 5000,
  send(agentId, frame) {
    frames.push(frame);
    if (frame.type === "agent:start") {
      setTimeout(() => {
        hub.receiveCloudFrame({ type: "agent:session", agentId, sessionId: "s-1" });
        if (mode === "ok") {
          hub.receiveCloudFrame({ type: "agent:status", agentId, status: "active", launchId: frame.launchId });
        } else {
          hub.receiveCloudFrame({ type: "agent:status", agentId, status: "inactive", launchId: frame.launchId });
          hub.receiveCloudFrame({
            type: "agent:activity", agentId, launchId: frame.launchId, clientSeq: 1,
            observedAtMs: Date.now(), detailKind: "computer_operation_failed",
            detail: "Devix start failed: boom", activityKind: null, isHeartbeat: false, entries: [],
          });
        }
      }, 20);
    }
    if (frame.type === "agent:stop") {
      setTimeout(() => {
        hub.receiveCloudFrame({ type: "agent:status", agentId, status: "inactive", launchId: frame.launchId });
      }, 10);
    }
    return 1;
  },
  close() {},
};
const hub = createDaemonHub({ db, publicUrl: "http://server.test", cloudRunner: fakeRunner });

// 1. happy start: launchId captured without a socket, completion resolves ok.
const started = hub.startAgents([member]);
const startResult = await started.completion;
assert.equal(startResult.ok, true);
assert.equal(startResult.state, "running");
assert.equal(startResult.launchId, frames[0].launchId);
assert.ok(hub.isStarted("a1"));
assert.equal(hub.snapshot().agents.find((a) => a.id === "a1").sessionId, "s-1");
const cloudMachine = hub.snapshot().computers.find((c) => c.id === config.cloudComputerId);
assert.equal(cloudMachine.online, true);

// 2. stop completes through the same wrapper.
const stopResult = await hub.stopAgents([member]).completion;
assert.equal(stopResult.ok, true);
assert.equal(stopResult.state, "stopped");
assert.ok(!hub.isStarted("a1"));

// 3. failed start: inactive frame -> start_rejected, fault activity -> error.
mode = "fail";
const failed = await hub.startAgents([member]).completion;
assert.equal(failed.ok, false);
assert.equal(failed.error, "start_rejected");
assert.equal(failed.state, "start_failed");
await new Promise((resolve) => setTimeout(resolve, 60));
const view = hub.snapshot().agents.find((a) => a.id === "a1");
assert.match(view.error || "", /boom/);

// 4. cloud model detection answers live without a daemon.
const models = await hub.detectRuntimeModels(config.cloudComputerId, "cloudagent");
assert.equal(models.outcome.kind, "live");
assert.ok(models.models.length === 1);

hub.close();
db.close();
console.log("T4_SMOKE_OK");