import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { addChannelMember, ensureDm, ensureGeneral, listChannelMembers } from "../src/channels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { getMemberByName, mintAgentToken, upsertMember } from "../src/members.js";
import { appendMessage, getMessageById, toHumanMessage } from "../src/messages.js";
import { normalizeMentions, parseMentions } from "../src/mentions.js";
import { connectDaemonSocket } from "./daemonClient.js";

function setup(t, options = {}) {
  const app = createApp({ dbPath: ":memory:", ...options });
  t.after(() => app.close());
  const general = ensureGeneral(app.db);
  const human = getMemberByName(app.db, "chencheng");
  const coder = getMemberByName(app.db, "coder");
  const planner = upsertMember(app.db, {
    kind: "agent",
    name: "planner",
    credentialKey: mintAgentToken(1),
    computerId: config.machineId,
  });
  addChannelMember(app.db, general.id, planner.id);
  return { app, general, human, coder, planner };
}

function publish(app, channel, sender, content) {
  const { message } = appendMessage(app.db, {
    channelId: channel.id,
    senderId: sender.id,
    senderType: sender.kind,
    content,
  });
  return { message, deliveries: app.fanout(message) };
}

async function connectRunningAgents(app, agentIds) {
  if (!app.server.listening) {
    await new Promise((resolve, reject) => {
      app.server.once("error", reject);
      app.server.listen(0, "127.0.0.1", resolve);
    });
  }
  const daemon = await connectDaemonSocket(app, config.computerApiKey);
  for (let attempts = 0; attempts < 100 && !daemon.frames.some((frame) => frame.type === "machine:context"); attempts += 1) {
    await delay(10);
  }
  daemon.send({ type: "ready", runtimes: ["codex"], runningAgents: agentIds });
  for (let attempts = 0; attempts < 100 && agentIds.some((id) => !app.hub.isStarted(id)); attempts += 1) {
    await delay(10);
  }
  return daemon;
}

test("G.7 mention routing reproduces all five delivery boundaries", async (t) => {
  const cases = [
    { content: "hello nobody", mode: "mention", expected: [] },
    { content: "@coder only you", mode: "mention", expected: ["coder"] },
    { content: "@coder @planner both", mode: "mention", expected: ["coder", "planner"] },
    { content: "@dave please look, cc @planner2", mode: "mention-or-all", expected: [] },
    { content: "thanks @coder. and @planner, done。", mode: "mention", expected: ["coder", "planner"] },
  ];
  for (const item of cases) {
    await t.test(item.content, (t) => {
      const { app, general, human } = setup(t, { fanoutMode: item.mode });
      const { deliveries } = publish(app, general, human, item.content);
      assert.deepEqual(deliveries.map((delivery) => delivery.agentName), item.expected);
      assert.ok(deliveries.every((delivery) => delivery.deliverySeq === 1));
      assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM message").get().count, 1);
      assert.equal(
        app.db.prepare("SELECT COUNT(*) AS count FROM delivery").get().count,
        item.expected.length,
      );
    });
  }
});

test("Unicode agent names support autocomplete-compatible mention routing", (t) => {
  const { app, general, human } = setup(t);
  const agent = upsertMember(app.db, {
    kind: "agent",
    name: "测试2号",
    credentialKey: mintAgentToken(2),
  });
  addChannelMember(app.db, general.id, agent.id);

  const mention = parseMentions("请 @测试2号 处理", listChannelMembers(app.db, general.id));
  assert.deepEqual(mention.names, ["测试2号"]);
  assert.deepEqual(mention.ids, [agent.id]);
  assert.deepEqual(mention.unknown, []);

  const result = publish(app, general, human, "请 @测试2号 处理");
  assert.deepEqual(result.deliveries.map((delivery) => delivery.agentName), ["测试2号"]);
  assert.equal(result.deliveries[0].mentioned, true);
  assert.equal(result.deliveries[0].routeReason, "direct");
});

test("display-name mentions resolve uniquely and ambiguous aliases never choose a recipient", (t) => {
  const { app, general, human, coder, planner } = setup(t);
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("产品经理", planner.id);

  const unique = parseMentions("请 @产品经理 确认需求", listChannelMembers(app.db, general.id));
  assert.deepEqual(unique.names, ["planner"]);
  assert.deepEqual(unique.ids, [planner.id]);
  assert.deepEqual(unique.unknown, []);
  const delivered = publish(app, general, human, "请 @产品经理 确认需求");
  assert.deepEqual(delivered.deliveries.map((delivery) => delivery.agentId), [planner.id]);

  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("产品经理", coder.id);
  const ambiguous = parseMentions("请 @产品经理 确认需求", listChannelMembers(app.db, general.id));
  assert.deepEqual(ambiguous.ids, []);
  assert.deepEqual(ambiguous.unknown, ["产品经理"]);
  assert.equal(ambiguous.hasTokens, true);
  assert.deepEqual(publish(app, general, human, "请 @产品经理 确认需求").deliveries, []);

  const canonical = parseMentions("@coder 仍按账号路由", listChannelMembers(app.db, general.id));
  assert.deepEqual(canonical.ids, [coder.id]);
  const structured = parseMentions(
    "请 @产品经理 确认需求",
    listChannelMembers(app.db, general.id),
    [planner.id],
  );
  assert.deepEqual(structured.ids, [planner.id]);
  assert.deepEqual(structured.unknown, []);
});

test("unknown mention resolves via unique substring; ambiguous or single-char stays unknown", (t) => {
  const { app, general, human, coder, planner } = setup(t);
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("fam念念", planner.id);
  const members = listChannelMembers(app.db, general.id);

  // 简称唯一命中：@念念 → fam念念，且改写为规范显示名、真实投递。
  const unique = parseMentions("@念念 接手保险方案", members);
  assert.deepEqual(unique.ids, [planner.id]);
  assert.deepEqual(unique.unknown, []);
  assert.equal(unique.hasTokens, true);
  assert.equal(normalizeMentions("@念念 接手保险方案", members).content, "@fam念念 接手保险方案");
  assert.deepEqual(
    publish(app, general, human, "@念念 接手保险方案").deliveries.map((delivery) => delivery.agentId),
    [planner.id],
  );

  // 两个成员都含该子串 → 歧义保持 unknown，不选收件人。
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("fam念念", coder.id);
  const ambiguous = parseMentions("@念念 接手", listChannelMembers(app.db, general.id));
  assert.deepEqual(ambiguous.ids, []);
  assert.deepEqual(ambiguous.unknown, ["念念"]);
  assert.deepEqual(publish(app, general, human, "@念念 接手").deliveries, []);

  // 单字符不参与兜底；与任何成员无子串关系的 token 仍 unknown。
  const single = parseMentions("@念 接手", members);
  assert.deepEqual(single.unknown, ["念"]);
  const stranger = parseMentions("@陌生人 接手", members);
  assert.deepEqual(stranger.unknown, ["陌生人"]);
});

test("group messages normalize mentions to display names and persist structured IDs", (t) => {
  const { app, general, human, coder, planner } = setup(t);
  const product = upsertMember(app.db, {
    kind: "agent",
    name: "product",
    credentialKey: mintAgentToken(3),
  });
  addChannelMember(app.db, general.id, product.id);
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("Product Owner", planner.id);
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("Product", product.id);
  app.db.prepare("UPDATE member SET display_name=? WHERE id=?").run("开发工程师", coder.id);

  const members = listChannelMembers(app.db, general.id);
  const longest = parseMentions("@Product Owner 请确认范围", members);
  assert.deepEqual(longest.ids, [planner.id]);
  assert.deepEqual(longest.unknown, []);

  const result = publish(app, general, human, "@planner 请确认，@coder 请实现");
  assert.equal(result.message.content, "@Product Owner 请确认，@开发工程师 请实现");
  assert.deepEqual(result.message.mentionIds, undefined);
  assert.equal(
    app.db.prepare("SELECT mentions_json FROM message WHERE id=?").get(result.message.id).mentions_json,
    JSON.stringify([planner.id, coder.id]),
  );
  assert.deepEqual(result.deliveries.map((delivery) => delivery.agentId), [coder.id, planner.id]);

  const dm = ensureDm(app.db, human.id, coder.id);
  const privateResult = publish(app, dm, human, "@coder 私信保持原样");
  assert.equal(privateResult.message.content, "@coder 私信保持原样");
  assert.equal(
    app.db.prepare("SELECT mentions_json FROM message WHERE id=?").get(privateResult.message.id).mentions_json,
    null,
  );
});

test("mention-or-one preserves directed mentions and persists automatic routing", (t) => {
  const { app, general, human } = setup(t);
  const automatic = publish(app, general, human, "hello nobody");
  assert.deepEqual(automatic.deliveries.map((delivery) => delivery.agentName), ["coder"]);
  assert.equal(automatic.deliveries[0].automatic, true);
  assert.equal(automatic.deliveries[0].routeReason, "auto");
  assert.equal(automatic.deliveries[0].sent, false);
  assert.equal(toHumanMessage(app.db, automatic.message).fanout[0].automatic, true);

  const explicit = publish(app, general, human, "@planner only you");
  assert.deepEqual(explicit.deliveries.map((delivery) => delivery.agentName), ["planner"]);
  assert.equal(explicit.deliveries[0].automatic, false);
  assert.equal(explicit.deliveries[0].routeReason, "direct");

  const multiple = publish(app, general, human, "@coder @planner both");
  assert.deepEqual(multiple.deliveries.map((delivery) => delivery.agentName), ["coder", "planner"]);
  assert.ok(multiple.deliveries.every((delivery) => !delivery.automatic));
  assert.deepEqual(publish(app, general, human, "@unknown hello").deliveries, []);
});

test("@all broadcasts to every channel agent once and marks each delivery mentioned", (t) => {
  const { app, general, human, coder, planner } = setup(t);
  const members = listChannelMembers(app.db, general.id);
  const mention = parseMentions("@ALL review this with @coder", members);
  assert.equal(mention.all, true);
  assert.equal(mention.hasTokens, true);
  assert.deepEqual(mention.ids, [coder.id]);
  assert.deepEqual(mention.unknown, []);

  const result = publish(app, general, human, "@ALL review this with @coder");
  assert.deepEqual(result.deliveries.map((delivery) => delivery.agentName), ["coder", "planner"]);
  assert.ok(result.deliveries.every((delivery) => delivery.mentioned));
  assert.ok(result.deliveries.every((delivery) => !delivery.automatic));
  assert.ok(result.deliveries.every((delivery) => delivery.routeReason === "direct"));
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery").get().count, 2);
  assert.equal(app.hub.drainEvents(coder).events[0].mentioned, true);
  assert.equal(app.hub.drainEvents(planner).events[0].mentioned, true);

  assert.deepEqual(publish(app, general, human, "@allison is not a broadcast").deliveries, []);
  const agentResult = publish(app, general, coder, "@all please review");
  assert.deepEqual(agentResult.deliveries.map((delivery) => delivery.agentName), ["planner"]);
});

test("mention-or-one prefers the most recent online agent participant", async (t) => {
  const { app, general, human, coder, planner } = setup(t);
  const daemon = await connectRunningAgents(app, [coder.id, planner.id]);
  try {
    assert.deepEqual(publish(app, general, coder, "coder status without mentions").deliveries, []);
    assert.deepEqual(publish(app, general, planner, "planner joined most recently").deliveries, []);

    const result = publish(app, general, human, "please continue");
    assert.deepEqual(result.deliveries.map((delivery) => delivery.agentName), ["planner"]);
    assert.equal(result.deliveries[0].automatic, true);
  } finally {
    await daemon.close();
  }
});

test("mention-or-one skips an offline recent participant for the online default", async (t) => {
  const { app, general, human, coder, planner } = setup(t);
  const daemon = await connectRunningAgents(app, [coder.id, planner.id]);
  try {
    publish(app, general, planner, "planner participated before going offline");
    const stopping = app.hub.stopAgents([planner], { strict: true });
    daemon.send({ type: "agent:status", agentId: planner.id, status: "inactive" });
    await stopping.completion;

    const result = publish(app, general, human, "who can continue?");
    assert.deepEqual(result.deliveries.map((delivery) => delivery.agentName), ["coder"]);
  } finally {
    await daemon.close();
  }
});

test("mention-or-one uses another online agent when the default is offline", async (t) => {
  const { app, general, human, planner } = setup(t);
  const daemon = await connectRunningAgents(app, [planner.id]);
  try {
    const result = publish(app, general, human, "default is offline");
    assert.deepEqual(result.deliveries.map((delivery) => delivery.agentName), ["planner"]);
  } finally {
    await daemon.close();
  }
});

test("mention-or-one falls back deterministically when the configured default is absent", async (t) => {
  // 回退依赖断连后 isStarted 尽快翻 false：注入极小宽限期。
  const { app, general, human, coder, planner } = setup(t, { defaultAgentName: "missing", disconnectGraceMs: 30 });
  const daemon = await connectRunningAgents(app, [planner.id]);
  assert.deepEqual(
    publish(app, general, human, "use the online agent").deliveries.map((delivery) => delivery.agentName),
    ["planner"],
  );
  await daemon.close();
  for (let attempts = 0; attempts < 100 && app.hub.isStarted(planner.id); attempts += 1) await delay(10);
  assert.deepEqual(
    publish(app, general, human, "queue for the first member").deliveries.map((delivery) => delivery.agentName),
    ["coder"],
  );
});

test("mention-or-all and broadcast differ only when mention tokens exist", (t) => {
  const fallback = setup(t, { fanoutMode: "mention-or-all" });
  const fallbackResult = publish(fallback.app, fallback.general, fallback.human, "hello everyone");
  assert.deepEqual(
    fallbackResult.deliveries.map((delivery) => delivery.agentName),
    ["coder", "planner"],
  );

  const broadcast = setup(t, { fanoutMode: "broadcast" });
  const humanResult = publish(broadcast.app, broadcast.general, broadcast.human, "@coder hello");
  assert.deepEqual(humanResult.deliveries.map((delivery) => delivery.agentName), ["coder", "planner"]);
  const agentResult = publish(broadcast.app, broadcast.general, broadcast.coder, "@planner review");
  assert.deepEqual(agentResult.deliveries.map((delivery) => delivery.agentName), ["planner"]);
  const events = broadcast.app.hub.drainEvents(broadcast.planner).events;
  assert.equal(events[0].mentioned, false);
  assert.equal(events[1].mentioned, true);
});

test("mention metadata is recipient-specific and human mentions are recognised", (t) => {
  const { app, general, human, coder, planner } = setup(t);
  const members = listChannelMembers(app.db, general.id);
  const mention = parseMentions("@chencheng asks @coder", members);
  assert.deepEqual(mention.names, ["coder"]);
  assert.deepEqual(mention.ids, [coder.id]);
  assert.deepEqual(mention.humanIds, [human.id]);
  assert.deepEqual(mention.humanNames, ["chencheng"]);
  assert.deepEqual(mention.unknown, []);

  publish(app, general, human, "@chencheng asks @coder");
  const coderEvent = app.hub.drainEvents(coder).events[0];
  assert.equal(coderEvent.mentioned, true);
  assert.deepEqual(coderEvent.mentions, ["coder"]);
  assert.deepEqual(coderEvent.mentioned_ids, [coder.id]);
  assert.deepEqual(coderEvent.non_member_mentions, []);
  assert.deepEqual(app.hub.drainEvents(planner).events, []);
});

test("hop guard gives each agent an independent allowance and resets after a human message", (t) => {
  const { app, general, human, coder, planner } = setup(t, { maxAgentHops: 2 });
  assert.deepEqual(publish(app, general, human, "@coder start").deliveries.map((x) => x.agentName), ["coder"]);
  assert.deepEqual(publish(app, general, coder, "@planner help").deliveries.map((x) => x.agentName), ["planner"]);
  assert.deepEqual(publish(app, general, planner, "@coder reviewed").deliveries.map((x) => x.agentName), ["coder"]);
  assert.deepEqual(publish(app, general, coder, "@planner changes applied").deliveries.map((x) => x.agentName), ["planner"]);

  const blocked = publish(app, general, coder, "@planner one message too many");
  assert.deepEqual(blocked.deliveries, []);
  assert.equal(getMessageById(app.db, blocked.message.id).content, "@planner one message too many");
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery").get().count, 4);

  assert.deepEqual(
    publish(app, general, planner, "@coder another agent still has allowance").deliveries.map((x) => x.agentName),
    ["coder"],
  );
  assert.deepEqual(publish(app, general, human, "@planner new task").deliveries.map((x) => x.agentName), ["planner"]);
  assert.deepEqual(publish(app, general, coder, "@planner allowance reset").deliveries.map((x) => x.agentName), ["planner"]);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM delivery").get().count, 7);
});
