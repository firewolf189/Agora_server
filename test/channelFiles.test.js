import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index.js";
import { addChannelMember, createChannel, ensureDm, ensureGeneral } from "../src/channels.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";
import { adminToken, withAdminAuth, withTokenQuery } from "./authHelper.js";

let authToken = null;

async function setup(t, options = {}) {
  const attachmentDir = await mkdtemp(path.join(os.tmpdir(), "raft-channel-files-"));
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
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("开发工程师", coder.id);
  return {
    app, general, coder, human, planner,
    base: `http://127.0.0.1:${app.server.address().port}`,
  };
}

async function request(base, route, { method = "GET", agent, body, form, headers = {} } = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: {
      ...agent ? { "X-Agent-Id": agent.id } : {},
      ...body !== undefined ? { "Content-Type": "application/json" } : {},
      ...withAdminAuth(authToken, headers),
    },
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

function send(base, agent, target, attachmentIds, idempotencyKey = null, content = "Shared document") {
  return request(base, "/internal/agent-api/send", {
    method: "POST", agent,
    body: { target, content, attachmentIds, idempotencyKey },
  });
}

function postHuman(base, channelId, content, idempotencyKey, mentionIds) {
  return request(base, `/api/channels/${channelId}/messages`, {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: mentionIds ? { content, mentionIds } : { content },
  });
}

function files(base, channelId, params = {}) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const suffix = search.size ? `?${search}` : "";
  return request(base, `/api/channels/${channelId}/files${suffix}`);
}

// Uploads one file and shares it in a single step, returning the attachment view.
async function share(base, agent, channelId, target, filename, content, mimeType, key) {
  const uploaded = await upload(base, agent, channelId, filename, content, mimeType);
  assert.equal(uploaded.status, 201, `upload ${filename} failed: ${uploaded.text}`);
  const sent = await send(base, agent, target, [uploaded.body.id], key);
  assert.equal(sent.status, 200, `send ${filename} failed: ${sent.text}`);
  return { ...uploaded.body, messageId: sent.body.messageId };
}

function openSse(base, route, headers = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = http.get(`${base}${withTokenQuery(route, authToken)}`, { headers }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`SSE returned HTTP ${res.statusCode}`));
        return;
      }
      const queued = [];
      const waiters = [];
      let buffer = "";
      const client = {
        next(predicate = () => true, timeout = 3_000) {
          const index = queued.findIndex(predicate);
          if (index >= 0) return Promise.resolve(queued.splice(index, 1)[0]);
          return new Promise((resolveNext, rejectNext) => {
            const waiter = { predicate, resolve: resolveNext, timer: null };
            waiter.timer = setTimeout(() => {
              const waiterIndex = waiters.indexOf(waiter);
              if (waiterIndex >= 0) waiters.splice(waiterIndex, 1);
              rejectNext(new Error("timed out waiting for SSE event"));
            }, timeout);
            waiters.push(waiter);
          });
        },
        close() {
          for (const waiter of waiters.splice(0)) clearTimeout(waiter.timer);
          req.destroy();
        },
      };
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        for (;;) {
          const boundary = buffer.indexOf("\n\n");
          if (boundary < 0) break;
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (!raw || raw.startsWith(":")) continue;
          const event = { event: "message", id: null, data: null };
          const data = [];
          for (const line of raw.split("\n")) {
            if (line.startsWith("event:")) event.event = line.slice(6).trim();
            else if (line.startsWith("id:")) event.id = line.slice(3).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
          }
          event.data = data.length ? JSON.parse(data.join("\n")) : null;
          const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(event));
          if (waiterIndex >= 0) {
            const [waiter] = waiters.splice(waiterIndex, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(event);
          } else {
            queued.push(event);
          }
        }
      });
      settled = true;
      resolve(client);
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

test("channel files aggregate thread deliverables and skip unshared uploads", async (t) => {
  const { app, base, general, coder } = await setup(t);
  const posted = await postHuman(base, general.id, "@coder 整理实现方案", "files-root-1", [coder.id]);
  assert.equal(posted.status, 201);
  const thread = posted.body.thread;
  assert.ok(thread, "mentioning an agent must create a task thread");
  const threadTarget = `#ALL:${thread.shortId}`;

  const deliverable = await share(
    base, coder, thread.id, threadTarget,
    "group-chat-plan.md", "# Plan\n", "text/markdown", "files-thread-1",
  );
  const notice = await share(
    base, coder, general.id, "#ALL",
    "notice.txt", "channel level notice", "text/plain", "files-channel-1",
  );
  // Uploaded but never attached to a message: an orphan pending cleanup.
  const orphan = await upload(base, coder, general.id, "orphan.bin", "junk");
  assert.equal(orphan.status, 201);

  const parent = await files(base, general.id);
  assert.equal(parent.status, 200);
  assert.equal(parent.body.total, 2);
  assert.equal(parent.body.hasMore, false);
  assert.deepEqual(parent.body.files.map((file) => file.filename).sort(), ["group-chat-plan.md", "notice.txt"]);
  assert.ok(!parent.body.files.some((file) => file.id === orphan.body.id));
  assert.equal(parent.body.channel.id, general.id);
  assert.equal(parent.body.channel.fileCount, 2);

  const threadFile = parent.body.files.find((file) => file.id === deliverable.id);
  assert.equal(threadFile.channelKind, "thread");
  assert.equal(threadFile.channelId, thread.id);
  assert.equal(threadFile.parentChannelId, general.id);
  assert.equal(threadFile.messageChannelId, thread.id);
  assert.equal(threadFile.messageId, deliverable.messageId);
  assert.ok(threadFile.messageSeq > 0);
  assert.equal(threadFile.uploaderId, coder.id);
  assert.equal(threadFile.uploaderName, "开发工程师");
  assert.equal(threadFile.mimeType, "text/markdown");
  assert.equal(threadFile.sizeBytes, Buffer.byteLength("# Plan\n"));
  assert.ok(threadFile.createdAt);

  const channelFile = parent.body.files.find((file) => file.id === notice.id);
  assert.equal(channelFile.channelKind, "public");
  assert.equal(channelFile.parentChannelId, null);
  assert.equal(channelFile.messageChannelId, general.id);

  // The thread panel only sees its own deliverable, not the parent channel file.
  const scoped = await files(base, thread.id);
  assert.equal(scoped.status, 200);
  assert.equal(scoped.body.total, 1);
  assert.deepEqual(scoped.body.files.map((file) => file.id), [deliverable.id]);

  const channels = await request(base, "/api/channels");
  const listed = channels.body.channels.find((channel) => channel.id === general.id);
  assert.equal(listed.fileCount, 2);
  const listedThread = channels.body.channels.find((channel) => channel.id === thread.id);
  assert.equal(listedThread.fileCount, 1);

  for (const id of [deliverable.id, notice.id]) {
    const download = await request(base, `/api/attachments/${id}`);
    assert.equal(download.status, 200);
  }
  assert.equal((await request(base, `/api/attachments/${orphan.body.id}`)).status, 404);

  // Agent CLI contract must stay untouched by the human-facing summary view.
  const history = await request(base, `/api/channels/${thread.id}/messages`);
  const shared = history.body.messages.find((message) => message.id === deliverable.messageId);
  assert.deepEqual(Object.keys(shared.attachments[0]).sort(), [
    "filename", "id", "mimeType", "sizeBytes", "thumbnailUrl",
  ]);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM attachment").get().count, 3);
});

test("a file shared by several messages is listed once with its first share as anchor", async (t) => {
  const { app, base, general, coder } = await setup(t);
  const uploaded = await upload(base, coder, general.id, "reused.md", "# Reused\n", "text/markdown");
  assert.equal(uploaded.status, 201);
  const first = await send(base, coder, "#ALL", [uploaded.body.id], "reuse-1");
  const second = await send(base, coder, "#ALL", [uploaded.body.id], "reuse-2");
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.notEqual(first.body.messageId, second.body.messageId);

  const page = await files(base, general.id);
  assert.equal(page.body.total, 1);
  assert.equal(page.body.files.length, 1);
  assert.equal(page.body.files[0].id, uploaded.body.id);
  assert.equal(page.body.files[0].messageId, first.body.messageId);
  const seqOf = (messageId) => Number(
    app.db.prepare("SELECT seq FROM message WHERE id=?").get(messageId).seq,
  );
  assert.equal(page.body.files[0].messageSeq, seqOf(first.body.messageId));
  assert.ok(seqOf(first.body.messageId) < seqOf(second.body.messageId));
  assert.deepEqual(page.body.uploaders, [{ id: coder.id, name: "开发工程师", count: 1 }]);
});

test("file search, type and uploader filters narrow the summary", async (t) => {
  const { base, general, coder, planner } = await setup(t);
  await share(base, coder, general.id, "#ALL", "50%_report.md", "half", "text/markdown", "filter-1");
  await share(base, coder, general.id, "#ALL", "shot.png", "png-bytes", "image/png", "filter-2");
  await share(base, coder, general.id, "#ALL", "data.bin", "bin-bytes", "application/octet-stream", "filter-3");
  await share(base, planner, general.id, "#ALL", "plan.md", "plan", "text/markdown", "filter-4");

  const all = await files(base, general.id);
  assert.equal(all.body.total, 4);
  assert.deepEqual(all.body.uploaders.map((item) => item.name), ["planner", "开发工程师"]);
  assert.deepEqual(all.body.uploaders.map((item) => item.count), [1, 3]);

  const byName = await files(base, general.id, { q: "report" });
  assert.deepEqual(byName.body.files.map((file) => file.filename), ["50%_report.md"]);
  assert.equal(byName.body.total, 1);

  const caseInsensitive = await files(base, general.id, { q: "PLAN" });
  assert.deepEqual(caseInsensitive.body.files.map((file) => file.filename), ["plan.md"]);

  // LIKE wildcards in the query must be escaped, not interpreted.
  const literalPercent = await files(base, general.id, { q: "50%" });
  assert.deepEqual(literalPercent.body.files.map((file) => file.filename), ["50%_report.md"]);
  const literalUnderscore = await files(base, general.id, { q: "%_re" });
  assert.deepEqual(literalUnderscore.body.files.map((file) => file.filename), ["50%_report.md"]);
  const noMatch = await files(base, general.id, { q: "does-not-exist" });
  assert.equal(noMatch.body.total, 0);
  assert.deepEqual(noMatch.body.files, []);

  const documents = await files(base, general.id, { type: "document" });
  assert.deepEqual(documents.body.files.map((file) => file.filename).sort(), ["50%_report.md", "plan.md"]);
  assert.equal(documents.body.total, 2);
  const images = await files(base, general.id, { type: "image" });
  assert.deepEqual(images.body.files.map((file) => file.filename), ["shot.png"]);
  const others = await files(base, general.id, { type: "other" });
  assert.deepEqual(others.body.files.map((file) => file.filename), ["data.bin"]);
  const unknownType = await files(base, general.id, { type: "bogus" });
  assert.equal(unknownType.body.total, 4);

  const byUploader = await files(base, general.id, { uploaderId: planner.id });
  assert.deepEqual(byUploader.body.files.map((file) => file.filename), ["plan.md"]);
  const combined = await files(base, general.id, { type: "document", uploaderId: coder.id, q: "report" });
  assert.deepEqual(combined.body.files.map((file) => file.filename), ["50%_report.md"]);
  // Facets stay scoped to the channel, independent of the active filters.
  assert.equal(combined.body.uploaders.length, 2);
});

test("file summary pages backwards with a stable composite cursor", async (t) => {
  const { base, general, coder } = await setup(t);
  const names = [];
  for (let index = 0; index < 5; index += 1) {
    const name = `page-${index}.md`;
    names.push(name);
    await share(base, coder, general.id, "#ALL", name, `body ${index}`, "text/markdown", `page-${index}`);
  }

  const seen = [];
  let cursor = {};
  for (let guard = 0; guard < 10; guard += 1) {
    const page = await files(base, general.id, { limit: 2, ...cursor });
    assert.equal(page.status, 200);
    assert.equal(page.body.total, 5);
    assert.ok(page.body.files.length > 0);
    assert.ok(page.body.files.length <= 2);
    for (const file of page.body.files) {
      assert.ok(!seen.includes(file.id), `duplicate file across pages: ${file.id}`);
      seen.push(file.id);
    }
    if (!page.body.hasMore) break;
    const last = page.body.files.at(-1);
    cursor = { before: last.createdAt, beforeId: last.id };
  }
  assert.equal(seen.length, 5);

  const ordered = await files(base, general.id, { limit: 200 });
  assert.deepEqual(ordered.body.files.map((file) => file.id), seen);
  const timestamps = ordered.body.files.map((file) => file.createdAt);
  assert.deepEqual(timestamps, [...timestamps].sort().reverse());
  assert.deepEqual(ordered.body.files.map((file) => file.filename), [...names].reverse());
});

test("file summary enforces channel membership", async (t) => {
  const { app, base, general, coder, human } = await setup(t);
  const secret = createChannel(app.db, {
    kind: "private", name: "secret", memberIds: [human.id, coder.id],
  });
  const hidden = createChannel(app.db, {
    kind: "private", name: "hidden", memberIds: [coder.id],
  });
  await share(base, coder, secret.id, "#secret", "secret.md", "s", "text/markdown", "acl-1");
  await share(base, coder, hidden.id, "#hidden", "hidden.md", "h", "text/markdown", "acl-2");

  const allowed = await files(base, secret.id);
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.body.files.map((file) => file.filename), ["secret.md"]);

  const denied = await files(base, hidden.id);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "channel_membership_required");

  const missing = await files(base, "00000000-0000-4000-8000-000000000000");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, "channel_not_found");

  // The parent channel badge never counts files from channels the human left.
  const parent = await files(base, general.id);
  assert.equal(parent.body.total, 0);
});

test("direct messages expose their own shared files", async (t) => {
  const { app, base, coder, human } = await setup(t);
  const dm = ensureDm(app.db, human.id, coder.id);
  const shared = await share(
    base, coder, dm.id, "dm:@chencheng", "dm-note.md", "# DM\n", "text/markdown", "dm-files-1",
  );

  const page = await files(base, dm.id);
  assert.equal(page.status, 200);
  assert.equal(page.body.total, 1);
  assert.equal(page.body.files[0].id, shared.id);
  assert.equal(page.body.files[0].channelKind, "dm");
  assert.equal(page.body.files[0].messageChannelId, dm.id);
  assert.equal(page.body.channel.fileCount, 1);

  const channels = await request(base, "/api/channels");
  const listed = channels.body.channels.find((channel) => channel.id === dm.id);
  assert.equal(listed.fileCount, 1);
  const generalListed = channels.body.channels.find((channel) => channel.kind === "public");
  assert.equal(generalListed.fileCount, 0);
});

test("files.changed reaches the thread and its parent channel over SSE", async (t) => {
  const { app, base, general, coder, human } = await setup(t);
  const posted = await postHuman(base, general.id, "@coder 交付文档", "files-sse-root", [coder.id]);
  assert.equal(posted.status, 201);
  const thread = posted.body.thread;
  const other = createChannel(app.db, { kind: "public", name: "other", memberIds: [coder.id, human.id] });

  const emitted = [];
  const onFilesChanged = (payload) => emitted.push(payload);
  app.hub.events.on("files.changed", onFilesChanged);
  t.after(() => app.hub.events.off("files.changed", onFilesChanged));

  const parentStream = await openSse(base, `/api/events?channel=${general.id}`);
  const threadStream = await openSse(base, `/api/events?channel=${thread.id}`);
  const otherStream = await openSse(base, `/api/events?channel=${other.id}`);
  try {
    const uploaded = await upload(base, coder, thread.id, "delivery.md", "# Delivery\n", "text/markdown");
    assert.equal(uploaded.status, 201);
    // An upload alone does not invalidate anything: the file is not shared yet.
    assert.equal(emitted.length, 0);

    const sent = await send(base, coder, `#ALL:${thread.shortId}`, [uploaded.body.id], "files-sse-1");
    assert.equal(sent.status, 200);

    assert.equal(emitted.length, 1);
    assert.deepEqual(emitted[0], {
      channelId: thread.id,
      parentChannelId: general.id,
      attachmentIds: [uploaded.body.id],
    });

    const parentEvent = await parentStream.next((event) => event.event === "files.changed");
    assert.equal(parentEvent.id, null, "invalidation signals must not move the reconnect cursor");
    assert.equal(parentEvent.data.channelId, thread.id);
    assert.equal(parentEvent.data.parentChannelId, general.id);
    assert.deepEqual(parentEvent.data.attachmentIds, [uploaded.body.id]);

    const threadEvent = await threadStream.next((event) => event.event === "files.changed");
    assert.equal(threadEvent.data.channelId, thread.id);

    // The thread message itself stays out of the parent channel message stream.
    const parentMessages = [];
    const collect = (event) => {
      if (event.event === "message.created") parentMessages.push(event.data.message);
      return false;
    };
    await parentStream.next(collect, 150).catch(() => {});
    assert.ok(!parentMessages.some((message) => message.channelId === thread.id));

    let unrelated = false;
    await otherStream.next((event) => {
      if (event.event === "files.changed") unrelated = true;
      return false;
    }, 150).catch(() => {});
    assert.equal(unrelated, false, "unrelated channels must not receive the signal");

    const page = await files(base, general.id);
    assert.equal(page.body.total, 1);
    assert.equal(page.body.files[0].id, uploaded.body.id);
  } finally {
    parentStream.close();
    threadStream.close();
    otherStream.close();
  }
});

test("thread.replies.changed reaches the parent channel over SSE with an authoritative count", async (t) => {
  const { app, base, general, coder, human } = await setup(t);
  const posted = await postHuman(base, general.id, "@coder 回复计数", "replies-sse-root", [coder.id]);
  assert.equal(posted.status, 201);
  const thread = posted.body.thread;
  const rootId = posted.body.message.id;
  const other = createChannel(app.db, { kind: "public", name: "replies-other", memberIds: [coder.id, human.id] });

  const parentStream = await openSse(base, `/api/events?channel=${general.id}`);
  const otherStream = await openSse(base, `/api/events?channel=${other.id}`);
  try {
    const first = await postHuman(base, thread.id, "线程回复一", "replies-sse-1");
    assert.equal(first.status, 201);
    const event = await parentStream.next((item) => item.event === "thread.replies.changed");
    assert.equal(event.id, null, "invalidation signals must not move the reconnect cursor");
    assert.equal(event.data.parentChannelId, general.id);
    assert.equal(event.data.threadId, thread.id);
    assert.equal(event.data.rootMessageId, rootId);
    assert.equal(event.data.replyCount, 1);

    const second = await postHuman(base, thread.id, "线程回复二", "replies-sse-2");
    assert.equal(second.status, 201);
    const event2 = await parentStream.next((item) => item.event === "thread.replies.changed");
    assert.equal(event2.data.replyCount, 2);

    let unrelated = false;
    await otherStream.next((item) => {
      if (item.event === "thread.replies.changed") unrelated = true;
      return false;
    }, 150).catch(() => {});
    assert.equal(unrelated, false, "unrelated channels must not receive the signal");
  } finally {
    parentStream.close();
    otherStream.close();
  }
});