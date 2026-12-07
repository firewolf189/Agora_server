import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";
import { addChannelMember, createChannel, ensureGeneral } from "../src/channels.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";
import { adminToken, withAdminAuth } from "./authHelper.js";

let authToken = null;

async function setup(t, options = {}) {
  const attachmentDir = await mkdtemp(path.join(os.tmpdir(), "raft-attachments-"));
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

async function request(base, route, { method = "GET", agent, body, form } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: withAdminAuth(authToken, {
      ...agent ? { "X-Agent-Id": agent.id } : {},
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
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

function upload(base, agent, channelId, filename, content, mimeType = "application/octet-stream") {
  const form = new FormData();
  form.append("file", new Blob([content], { type: mimeType }), filename);
  form.append("channelId", channelId);
  return request(base, "/internal/agent-api/upload", { method: "POST", agent, form });
}

function send(base, agent, target, attachmentIds, idempotencyKey = null) {
  return request(base, "/internal/agent-api/send", {
    method: "POST", agent,
    body: { target, content: "Shared document", attachmentIds, idempotencyKey },
  });
}

test("agent attachments survive send, idempotency, history, and member downloads", async (t) => {
  const { app, base, general, coder, planner } = await setup(t);
  const content = "# Design\n\nAttachment payload\n";
  const uploaded = await upload(base, coder, general.id, "design.md", content, "text/markdown");
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.filename, "design.md");
  assert.equal(uploaded.body.mimeType, "text/markdown");
  assert.equal(uploaded.body.sizeBytes, Buffer.byteLength(content));
  const attachmentId = uploaded.body.id;
  const realtimeMessages = [];
  const onRealtimeMessage = (message) => realtimeMessages.push(message);
  app.hub.events.on("message.created", onRealtimeMessage);
  t.after(() => app.hub.events.off("message.created", onRealtimeMessage));

  const ownerDownload = await request(base, `/internal/agent-api/attachments/${attachmentId}`, { agent: coder });
  assert.equal(ownerDownload.status, 200);
  assert.equal(ownerDownload.text, content);
  assert.equal(
    crypto.createHash("sha256").update(ownerDownload.text).digest("hex"),
    app.db.prepare("SELECT sha256 FROM attachment WHERE id=?").get(attachmentId).sha256,
  );
  assert.equal((await request(base, `/internal/agent-api/attachments/${attachmentId}`, { agent: planner })).status, 404);

  const sent = await send(base, coder, "#ALL", [attachmentId, attachmentId], "attachment-message-1");
  assert.equal(sent.status, 200);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message_attachment").get().count, 1);
  assert.equal(realtimeMessages.length, 1);
  assert.deepEqual(realtimeMessages[0].attachments, [uploaded.body]);

  const retry = await send(base, coder, "#ALL", [attachmentId, attachmentId], "attachment-message-1");
  assert.equal(retry.status, 200);
  assert.equal(retry.body.messageId, sent.body.messageId);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message").get().count, 1);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message_attachment").get().count, 1);

  const agentHistory = await request(base, "/internal/agent-api/history?channel=%23ALL", { agent: planner });
  assert.deepEqual(agentHistory.body.messages[0].attachments, [uploaded.body]);
  const humanHistory = await request(base, `/api/channels/${general.id}/messages`);
  assert.deepEqual(humanHistory.body.messages[0].attachments, [uploaded.body]);

  const agentDownload = await request(base, `/internal/agent-api/attachments/${attachmentId}`, { agent: planner });
  assert.equal(agentDownload.status, 200);
  assert.equal(agentDownload.text, content);
  const webPreview = await request(base, `/api/attachments/${attachmentId}?disposition=inline`);
  assert.equal(webPreview.status, 200);
  assert.equal(webPreview.text, content);
  assert.match(webPreview.headers.get("content-disposition"), /^inline;/);
  assert.equal(webPreview.headers.get("x-content-type-options"), "nosniff");
});

test("attachment ownership, channel scope, and safe download disposition are enforced", async (t) => {
  const { app, base, coder, human, planner } = await setup(t);
  const privateChannel = createChannel(app.db, {
    kind: "private", name: "docs", memberIds: [human.id, planner.id],
  });
  assert.equal((await upload(base, coder, privateChannel.id, "denied.md", "no")).status, 403);
  const uploaded = await upload(base, planner, privateChannel.id, "private.pdf", "%PDF-1.4 private", "application/pdf");
  assert.equal(uploaded.status, 201);
  assert.equal((await request(base, `/api/attachments/${uploaded.body.id}?disposition=inline`)).status, 404);

  const messageCount = app.db.prepare("SELECT COUNT(*) AS count FROM message").get().count;
  const stolen = await send(base, coder, "#ALL", [uploaded.body.id]);
  assert.equal(stolen.status, 400);
  assert.equal(stolen.body.code, "attachment_not_available");
  const crossChannel = await send(base, planner, "#ALL", [uploaded.body.id]);
  assert.equal(crossChannel.status, 400);
  assert.equal(crossChannel.body.code, "attachment_channel_mismatch");
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message").get().count, messageCount);

  const sent = await send(base, planner, privateChannel.id, [uploaded.body.id]);
  assert.equal(sent.status, 200);
  const webDownload = await request(base, `/api/attachments/${uploaded.body.id}?disposition=inline`);
  assert.equal(webDownload.status, 200);
  assert.match(webDownload.headers.get("content-disposition"), /^attachment;/);
  assert.equal(webDownload.headers.get("x-content-type-options"), "nosniff");
  assert.equal((await request(base, `/internal/agent-api/attachments/${uploaded.body.id}`, { agent: coder })).status, 404);
});

test("empty, oversized, and excessive message attachments fail without partial state", async (t) => {
  const { app, base, general, coder } = await setup(t, { maxAttachmentBytes: 16 });
  assert.equal((await upload(base, coder, general.id, "empty.txt", "", "text/plain")).status, 400);
  assert.equal((await upload(base, coder, general.id, "large.txt", "12345678901234567", "text/plain")).status, 413);
  assert.deepEqual(await readdir(app.attachmentStorage.directory), []);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM attachment").get().count, 0);

  const ids = [];
  for (let index = 0; index < 6; index += 1) {
    const result = await upload(base, coder, general.id, `${index}.txt`, String(index), "text/plain");
    assert.equal(result.status, 201);
    ids.push(result.body.id);
  }
  const sent = await send(base, coder, "#ALL", ids);
  assert.equal(sent.status, 400);
  assert.equal(sent.body.code, "too_many_attachments");
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message").get().count, 0);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message_attachment").get().count, 0);
});

test("orphan cleanup removes only old unlinked attachments and their files", async (t) => {
  const { app, base, general, coder } = await setup(t);
  const orphan = await upload(base, coder, general.id, "orphan.txt", "orphan", "text/plain");
  const linked = await upload(base, coder, general.id, "linked.txt", "linked", "text/plain");
  assert.equal((await send(base, coder, "#ALL", [linked.body.id])).status, 200);
  const orphanRow = app.db.prepare("SELECT * FROM attachment WHERE id=?").get(orphan.body.id);
  const linkedRow = app.db.prepare("SELECT * FROM attachment WHERE id=?").get(linked.body.id);

  assert.equal(app.attachmentStorage.cleanupOrphans(app.db, { olderThanMs: 0 }), 1);
  assert.equal(app.db.prepare("SELECT * FROM attachment WHERE id=?").get(orphan.body.id), undefined);
  assert.equal(app.db.prepare("SELECT * FROM attachment WHERE id=?").get(linked.body.id).id, linked.body.id);
  await assert.rejects(access(path.join(app.attachmentStorage.directory, orphanRow.storage_key)));
  await access(path.join(app.attachmentStorage.directory, linkedRow.storage_key));
});

test("non-ASCII attachment filenames round-trip as UTF-8", async (t) => {
  const { app, base, general, coder, planner } = await setup(t);
  const filename = "群聊附件分享功能实现方案.md";
  const content = "# 实现方案\n\n中文文件名回归用例\n";
  const uploaded = await upload(base, coder, general.id, filename, content, "text/markdown");
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.filename, filename);
  assert.equal(uploaded.body.mimeType, "text/markdown");
  assert.equal(uploaded.body.sizeBytes, Buffer.byteLength(content));
  assert.equal(
    app.db.prepare("SELECT filename FROM attachment WHERE id=?").get(uploaded.body.id).filename,
    filename,
  );

  assert.equal((await send(base, coder, "#ALL", [uploaded.body.id])).status, 200);
  const history = await request(base, `/api/channels/${general.id}/messages`);
  assert.deepEqual(history.body.messages[0].attachments, [uploaded.body]);

  const download = await request(base, `/internal/agent-api/attachments/${uploaded.body.id}`, { agent: planner });
  assert.equal(download.status, 200);
  assert.equal(download.text, content);
  const disposition = download.headers.get("content-disposition");
  assert.ok(disposition.includes(`filename*=UTF-8''${encodeURIComponent(filename)}`));
  assert.ok(!disposition.includes("ç¾¤"), `latin1 mojibake leaked into disposition: ${disposition}`);
});

test("HTML previews inline under a sandbox CSP, with a 5MB ceiling and legacy extension fallback", async (t) => {
  const { app, base, general, coder } = await setup(t);
  const html = "<!doctype html><html><body><h1>Report</h1><script>document.body.dataset.ok = '1'</script></body></html>";
  // The extension map now normalizes HTML even when the client declares octet-stream.
  const uploaded = await upload(base, coder, general.id, "report.html", html, "application/octet-stream");
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.mimeType, "text/html");
  assert.equal((await send(base, coder, "#ALL", [uploaded.body.id])).status, 200);

  const inline = await request(base, `/api/attachments/${uploaded.body.id}?disposition=inline`);
  assert.equal(inline.status, 200);
  assert.equal(inline.text, html);
  assert.equal(inline.headers.get("content-type"), "text/html");
  assert.match(inline.headers.get("content-disposition"), /^inline;/);
  // Scripts may run for charts, but never against the app origin.
  assert.equal(inline.headers.get("content-security-policy"), "sandbox allow-scripts");
  assert.equal(inline.headers.get("x-content-type-options"), "nosniff");

  const download = await request(base, `/api/attachments/${uploaded.body.id}`);
  assert.match(download.headers.get("content-disposition"), /^attachment;/);
  assert.equal(download.headers.get("content-security-policy"), null);

  // Legacy rows stored octet-stream before the extension map knew HTML: they
  // must preview by extension fallback, without any migration.
  app.db.prepare("UPDATE attachment SET mime_type='application/octet-stream' WHERE id=?").run(uploaded.body.id);
  const legacyInline = await request(base, `/api/attachments/${uploaded.body.id}?disposition=inline`);
  assert.equal(legacyInline.status, 200);
  assert.equal(legacyInline.headers.get("content-type"), "text/html");
  assert.equal(legacyInline.headers.get("content-security-policy"), "sandbox allow-scripts");
  const files = await request(base, `/api/channels/${general.id}/files?type=document`);
  assert.equal(files.status, 200);
  const listed = files.body.files.find((file) => file.id === uploaded.body.id);
  assert.ok(listed, "legacy .html must be classified as a document");
  assert.equal(listed.mimeType, "text/html");

  // Between the old 2MB text ceiling and the new 5MB HTML ceiling: previewable.
  const midHtml = `<html><body>${"x".repeat(3 * 1024 * 1024)}</body></html>`;
  const mid = await upload(base, coder, general.id, "mid.html", midHtml, "application/octet-stream");
  assert.equal(mid.status, 201);
  assert.equal((await send(base, coder, "#ALL", [mid.body.id])).status, 200);
  const midInline = await request(base, `/api/attachments/${mid.body.id}?disposition=inline`);
  assert.match(midInline.headers.get("content-disposition"), /^inline;/);
  assert.equal(midInline.headers.get("content-security-policy"), "sandbox allow-scripts");

  // Above 5MB the HTML falls back to download-only, like any oversized file.
  const bigHtml = `<html><body>${"x".repeat(5 * 1024 * 1024)}</body></html>`;
  const big = await upload(base, coder, general.id, "big.html", bigHtml, "application/octet-stream");
  assert.equal(big.status, 201);
  assert.equal((await send(base, coder, "#ALL", [big.body.id])).status, 200);
  const bigInline = await request(base, `/api/attachments/${big.body.id}?disposition=inline`);
  assert.equal(bigInline.status, 200);
  assert.match(bigInline.headers.get("content-disposition"), /^attachment;/);
  assert.equal(bigInline.headers.get("content-security-policy"), null);
});

test("image previews allow up to 20MB while text keeps the 2MB ceiling", async (t) => {
  const { base, general, coder } = await setup(t);
  // Phone photos and screenshots routinely exceed the old 2MB text ceiling;
  // a 3MB image must preview inline instead of being download-only.
  const photo = "x".repeat(3 * 1024 * 1024);
  const uploaded = await upload(base, coder, general.id, "photo.png", photo, "application/octet-stream");
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.mimeType, "image/png");
  assert.equal((await send(base, coder, "#ALL", [uploaded.body.id])).status, 200);
  const inline = await request(base, `/api/attachments/${uploaded.body.id}?disposition=inline`);
  assert.equal(inline.status, 200);
  assert.match(inline.headers.get("content-disposition"), /^inline;/);
  assert.equal(inline.headers.get("content-type"), "image/png");
  assert.equal(inline.headers.get("content-security-policy"), null);

  // Above 20MB images fall back to download-only, like any oversized file.
  const huge = await upload(base, coder, general.id, "huge.png", "x".repeat(20 * 1024 * 1024 + 1), "image/png");
  assert.equal(huge.status, 201);
  assert.equal((await send(base, coder, "#ALL", [huge.body.id])).status, 200);
  const hugeInline = await request(base, `/api/attachments/${huge.body.id}?disposition=inline`);
  assert.equal(hugeInline.status, 200);
  assert.match(hugeInline.headers.get("content-disposition"), /^attachment;/);

  // The text ceiling is unchanged: a 3MB .txt stays download-only.
  const bigText = await upload(base, coder, general.id, "big.txt", "x".repeat(3 * 1024 * 1024), "text/plain");
  assert.equal(bigText.status, 201);
  assert.equal((await send(base, coder, "#ALL", [bigText.body.id])).status, 200);
  const textInline = await request(base, `/api/attachments/${bigText.body.id}?disposition=inline`);
  assert.equal(textInline.status, 200);
  assert.match(textInline.headers.get("content-disposition"), /^attachment;/);
});
