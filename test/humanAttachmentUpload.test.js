import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";
import { addChannelMember, createChannel, createThread, ensureDm, ensureGeneral } from "../src/channels.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";
import { formatIncomingMessage } from "../src/cloudMessageFormat.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

async function setup(t, options = {}) {
  const attachmentDir = await mkdtemp(path.join(os.tmpdir(), "agora-human-attachments-"));
  const app = createApp({ dbPath: ":memory:", attachmentDir, ...options });
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await app.close();
    await rm(attachmentDir, { recursive: true, force: true });
  });
  const general = ensureGeneral(app.db);
  authToken = adminToken(app);
  const coder = getMemberByName(app.db, "coder");
  const human = getMemberByName(app.db, "chencheng");
  const planner = upsertMember(app.db, {
    kind: "agent", name: "planner", credentialKey: mintAgentToken(7),
  });
  addChannelMember(app.db, general.id, planner.id);
  return {
    app, general, coder, human, planner,
    base: `http://127.0.0.1:${app.server.address().port}`,
  };
}

async function request(base, route, { method = "GET", agent, body, form, headers = {} } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: withAdminAuth(authToken, {
      ...agent ? { "X-Agent-Id": agent.id } : {},
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...headers,
    }),
    body: form || (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    text,
    body: text && response.headers.get("content-type")?.includes("application/json")
      ? JSON.parse(text) : null,
  };
}

function humanUpload(base, channelId, filename, content, mimeType = "text/plain") {
  const form = new FormData();
  form.append("file", new Blob([content], { type: mimeType }), filename);
  form.append("channelId", channelId);
  return request(base, "/api/attachments", { method: "POST", form });
}

function agentUpload(base, agent, channelId, filename, content, mimeType = "text/plain") {
  const form = new FormData();
  form.append("file", new Blob([content], { type: mimeType }), filename);
  form.append("channelId", channelId);
  return request(base, "/internal/agent-api/upload", { method: "POST", agent, form });
}

function humanSend(base, channelId, body, idempotencyKey = null) {
  return request(base, `/api/channels/${encodeURIComponent(channelId)}/messages`, {
    method: "POST",
    body,
    headers: idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {},
  });
}

test("human uploads attach to channel messages, survive idempotency, and reach agents", async (t) => {
  const { app, base, general, planner } = await setup(t);
  const capabilities = await request(base, "/api/attachments/capabilities");
  assert.equal(capabilities.status, 200);
  assert.equal(capabilities.body.maxAttachments, 5);
  assert.ok(capabilities.body.maxBytes > 0);

  const content = "# 方案\n\n人类上传的附件\n";
  const uploaded = await humanUpload(base, general.id, "方案.md", content, "text/markdown");
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.filename, "方案.md");
  assert.equal(uploaded.body.mimeType, "text/markdown");
  assert.equal(uploaded.body.sizeBytes, Buffer.byteLength(content));
  const attachmentId = uploaded.body.id;
  assert.equal(
    app.db.prepare("SELECT uploader_agent_id FROM attachment WHERE id=?").get(attachmentId).uploader_agent_id,
    app.db.prepare("SELECT id FROM member WHERE name='chencheng'").get().id,
  );

  const sent = await humanSend(base, general.id, { content: "请查收", attachmentIds: [attachmentId] }, "human-attach-1");
  assert.equal(sent.status, 201);
  assert.deepEqual(sent.body.message.attachments, [uploaded.body]);

  const retry = await humanSend(base, general.id, { content: "请查收", attachmentIds: [attachmentId] }, "human-attach-1");
  assert.equal(retry.status, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.message.id, sent.body.message.id);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message_attachment").get().count, 1);

  const agentHistory = await request(base, "/internal/agent-api/history?channel=%23ALL", { agent: planner });
  assert.deepEqual(agentHistory.body.messages[0].attachments, [uploaded.body]);
  const agentDownload = await request(base, `/internal/agent-api/attachments/${attachmentId}`, { agent: planner });
  assert.equal(agentDownload.status, 200);
  assert.equal(agentDownload.text, content);
  const humanDownload = await request(base, `/api/attachments/${attachmentId}`);
  assert.equal(humanDownload.status, 200);
  assert.equal(humanDownload.text, content);

  const delivery = formatIncomingMessage({
    channel_type: "regular",
    channel_name: "ALL",
    message_id: sent.body.message.id,
    timestamp: sent.body.message.createdAt,
    sender_type: "human",
    sender_name: "chencheng",
    content: "请查收",
    attachments: sent.body.message.attachments,
  });
  assert.ok(delivery.includes(`方案.md (id:${attachmentId})`));
  assert.ok(delivery.includes("agora attachment view"));

  const files = await request(base, `/api/channels/${general.id}/files`);
  assert.equal(files.status, 200);
  const listed = files.body.files.find((file) => file.id === attachmentId);
  assert.ok(listed, "human upload must appear in the channel files panel");
  assert.equal(listed.uploaderName, "chencheng");
});

test("attachment-only human messages are allowed; fully empty ones rejected", async (t) => {
  const { base, general } = await setup(t);
  const uploaded = await humanUpload(base, general.id, "only.txt", "attachment only");
  assert.equal(uploaded.status, 201);
  const sent = await humanSend(base, general.id, { content: "", attachmentIds: [uploaded.body.id] });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.message.content, "");
  assert.deepEqual(sent.body.message.attachments, [uploaded.body]);

  const empty = await humanSend(base, general.id, { content: "   " });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.code, "content_required");
  const emptyWithIds = await humanSend(base, general.id, { content: "", attachmentIds: [] });
  assert.equal(emptyWithIds.status, 400);
  assert.equal(emptyWithIds.body.code, "content_required");
});

test("human attachment ownership, scope, membership, auth, and limits are enforced", async (t) => {
  const { app, base, general, coder, human, planner } = await setup(t, { maxAttachmentBytes: 16 });
  const unauthenticated = await fetch(`${base}/api/attachments`, { method: "POST" });
  assert.equal(unauthenticated.status, 401);

  assert.equal((await humanUpload(base, general.id, "empty.txt", "")).status, 400);
  assert.equal((await humanUpload(base, general.id, "large.txt", "12345678901234567")).status, 413);
  assert.deepEqual(await readdir(app.attachmentStorage.directory), []);

  const privateChannel = createChannel(app.db, {
    kind: "private", name: "agents-only", memberIds: [planner.id],
  });
  assert.equal((await humanUpload(base, privateChannel.id, "denied.txt", "no")).status, 403);

  const agentOwned = await agentUpload(base, coder, general.id, "agent.txt", "agent file");
  assert.equal(agentOwned.status, 201);
  const stolen = await humanSend(base, general.id, { content: "steal", attachmentIds: [agentOwned.body.id] });
  assert.equal(stolen.status, 400);
  assert.equal(stolen.body.code, "attachment_not_available");

  const sharedPrivate = createChannel(app.db, {
    kind: "private", name: "docs", memberIds: [human.id, planner.id],
  });
  const scoped = await humanUpload(base, sharedPrivate.id, "private.txt", "private");
  assert.equal(scoped.status, 201);
  const crossChannel = await humanSend(base, general.id, { content: "cross", attachmentIds: [scoped.body.id] });
  assert.equal(crossChannel.status, 400);
  assert.equal(crossChannel.body.code, "attachment_channel_mismatch");

  const tooMany = await setup(t);
  const ids = [];
  for (let index = 0; index < 6; index += 1) {
    const result = await humanUpload(tooMany.base, tooMany.general.id, `${index}.txt`, String(index));
    assert.equal(result.status, 201);
    ids.push(result.body.id);
  }
  const excessive = await humanSend(tooMany.base, tooMany.general.id, { content: "too many", attachmentIds: ids });
  assert.equal(excessive.status, 400);
  assert.equal(excessive.body.code, "too_many_attachments");
  assert.equal(tooMany.app.db.prepare("SELECT COUNT(*) AS count FROM message").get().count, 0);
});

test("human attachments work in DMs, explicit threads, and mention-created threads", async (t) => {
  const { app, base, general, coder, human, planner } = await setup(t);

  const dm = ensureDm(app.db, human.id, coder.id);
  const dmUpload = await humanUpload(base, dm.id, "dm.txt", "dm payload");
  assert.equal(dmUpload.status, 201);
  const dmSent = await humanSend(base, dm.id, { content: "私聊附件", attachmentIds: [dmUpload.body.id] });
  assert.equal(dmSent.status, 201);
  assert.deepEqual(dmSent.body.message.attachments, [dmUpload.body]);

  const root = await humanSend(base, general.id, { content: "root message" });
  assert.equal(root.status, 201);
  const thread = createThread(app.db, general.id, root.body.message.id);
  const threadUpload = await humanUpload(base, thread.id, "thread.txt", "thread payload");
  assert.equal(threadUpload.status, 201);
  const threadSent = await humanSend(base, thread.id, { content: "线程附件", attachmentIds: [threadUpload.body.id] });
  assert.equal(threadSent.status, 201);
  assert.deepEqual(threadSent.body.message.attachments, [threadUpload.body]);

  const mentionUpload = await humanUpload(base, general.id, "mention.txt", "mention payload");
  assert.equal(mentionUpload.status, 201);
  const mentionSent = await humanSend(base, general.id, {
    content: "@planner 看一下这个附件",
    mentionIds: [planner.id],
    attachmentIds: [mentionUpload.body.id],
  });
  assert.equal(mentionSent.status, 201);
  assert.ok(mentionSent.body.thread, "mention must auto-create a thread");
  assert.deepEqual(mentionSent.body.message.attachments, [mentionUpload.body]);
  const files = await request(base, `/api/channels/${general.id}/files`);
  const ids = files.body.files.map((file) => file.id);
  assert.ok(ids.includes(threadUpload.body.id), "thread file must roll up to parent channel");
  assert.ok(ids.includes(mentionUpload.body.id), "mention-thread file must roll up to parent channel");
});