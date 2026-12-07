import crypto from "node:crypto";
import {
  createChannel,
  getChannelById,
  getChannelByName,
  listChannelMembers,
  syncGeneralMembers,
} from "./channels.js";
import {
  createPendingComputer,
  getComputerById,
  getComputerByName,
  isVirtualComputer,
  listComputers,
  parseRuntimes,
} from "./computers.js";
import { now, withTransaction } from "./db.js";
import { appendMessage } from "./messages.js";
import { getMemberByHandle, listMembers, upsertMember } from "./members.js";
import { validComputerName } from "./computers.js";
import { validUnicodeName } from "./nameRules.js";

const STEPS = ["computer_created", "computer_bound", "sample_created", "first_topic"];

function fail(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  throw error;
}

// 文案即角色设定（description 直接下发给 daemon）。种子话题由 Agent 发出，
// 避免把 human 的首条消息提前占用，导致步骤⑤「发起首个话题」误判完成。
export const TEMPLATES = {
  T1: {
    key: "T1",
    title: "三 Agent 协作",
    description: "设计师拆需求、工程师写实现、测试员挑毛病，覆盖研发闭环。",
    channelName: "示例协作",
    channelDescription: "示例：设计师、工程师、测试员一起完成一个小需求",
    agents: [
      { name: "designer", displayName: "设计师", description: "负责把需求拆成清晰的方案和步骤，先想清楚再动手。" },
      { name: "engineer", displayName: "工程师", description: "负责把方案落成可运行的代码，遇到实现问题直接找我。" },
      { name: "tester", displayName: "测试员", description: "负责挑毛病和验收，发布之前请务必叫上我。" },
    ],
    seeds: [
      { by: 0, content: "大家好，我是设计师，负责把需求拆成清晰的方案和步骤，有想法直接 @我。" },
      { by: 1, content: "我是工程师，负责把方案落成可运行的代码，有实现问题找我。" },
      { by: 2, content: "我是测试员，负责挑毛病和验收，发布前请叫我。" },
      { by: 2, content: "@设计师 请把「把频道里的一条消息自动生成待办」拆成实现方案，工程师随后跟进。" },
    ],
  },
  T2: {
    key: "T2",
    title: "多 Agent 研讨",
    description: "调研员给事实、反方挑风险、总结员收敛结论，适合做决策讨论。",
    channelName: "示例研讨",
    channelDescription: "示例：调研员、反方、总结员围绕一个议题展开讨论",
    agents: [
      { name: "researcher", displayName: "调研员", description: "负责找资料、核对事实，先给大家铺好事实底座。" },
      { name: "skeptic", displayName: "反方", description: "专门挑漏洞和风险，话说得直，请多包涵。" },
      { name: "summarizer", displayName: "总结员", description: "负责收敛各方观点，给出最终结论和行动项。" },
    ],
    seeds: [
      { by: 0, content: "大家好，我是调研员，负责找资料、核对事实，先给大家铺事实底座。" },
      { by: 1, content: "我是反方，专门挑漏洞和风险，话说得直请多包涵。" },
      { by: 2, content: "我是总结员，负责收敛各方观点，给出最终结论。" },
      { by: 2, content: "本期研讨题：小团队该不该自建 AI Agent 平台？@调研员 先给资料和事实。" },
    ],
  },
  T3: {
    key: "T3",
    title: "定时任务",
    description: "日报员按定时任务每天汇总进展，适合养成固定节奏。",
    channelName: "示例日报",
    channelDescription: "示例：日报员每天定时汇总本频道进展",
    agents: [
      { name: "reporter", displayName: "日报员", description: "负责汇总频道当天进展，按提醒定时产出日报。" },
    ],
    seeds: [
      { by: 0, content: "大家好，我是日报员，每天 20:00 会汇总本频道当天的进展，生成一份日报。" },
      { by: 0, content: "定时已就绪：每天 20:00 自动生成日报。想调整时间或内容，直接 @我。" },
    ],
  },
};

export function templateSummaries() {
  return Object.values(TEMPLATES).map((template) => ({
    key: template.key,
    title: template.title,
    description: template.description,
    channelName: template.channelName,
    agentCount: template.agents.length,
  }));
}

function recordStep(db, humanId, step, at) {
  db.prepare("INSERT OR IGNORE INTO onboarding_event (account_id,step,at) VALUES (?,?,?)")
    .run(humanId, step, at || now());
  return db.prepare("SELECT at FROM onboarding_event WHERE account_id=? AND step=?")
    .get(humanId, step).at;
}

function ownedComputers(db, humanId) {
  return listComputers(db).filter((computer) =>
    computer.owner_id === humanId && !isVirtualComputer(computer));
}

// 步骤①按「存在」派生，②按「真正绑定」派生（attach 写入 api_key_hash /
// daemon 上报 ready_at）。注意：owner_id 在建机时就写了，不能作为绑定信号，
// 否则①和②同时完成；报表侧「有效注册」口径仍按 owner_id 统计（P0-5）。
export function onboardingState(db, humanId) {
  const computers = ownedComputers(db, humanId);
  const createdAt = computers.map((computer) => computer.created_at).filter(Boolean).sort()[0] || null;
  const bound = computers.find((computer) => computer.api_key_hash || computer.ready_at) || null;
  const boundAt = bound ? (bound.ready_at || bound.last_seen_at || bound.created_at) : null;

  const stateRow = db.prepare("SELECT * FROM onboarding_state WHERE account_id=?").get(humanId) || null;
  let sampleChannel = null;
  if (stateRow?.sample_channel_id) {
    const channel = getChannelById(db, stateRow.sample_channel_id);
    if (channel && channel.owner_id === humanId && !channel.archived_at) sampleChannel = channel;
  }

  // 首话题不限定示例频道：TC B-03 允许在 #ALL @ 自己的 Agent 发言即算激活。
  const firstTopic = db.prepare(
    `SELECT MIN(m.created_at) AS at FROM message m JOIN channel c ON c.id=m.channel_id
     WHERE m.sender_id=? AND m.sender_type='human' AND c.owner_id=?`,
  ).get(humanId, humanId);

  const evidence = {
    computer_created: createdAt,
    computer_bound: boundAt,
    sample_created: sampleChannel ? stateRow.updated_at : null,
    first_topic: firstTopic?.at || null,
  };
  const steps = {};
  for (const step of STEPS) {
    const at = evidence[step];
    steps[step] = { done: Boolean(at), at: at ? recordStep(db, humanId, step, at) : null };
  }
  return {
    steps,
    activated: steps.computer_bound.done && steps.first_topic.done,
    sampleChannelId: sampleChannel?.id || null,
    sampleChannelName: sampleChannel?.name || null,
    templateKey: sampleChannel ? stateRow.template_key || null : null,
    templates: templateSummaries(),
  };
}

// 引导建机幂等：已有未绑定机直接复用，否则按唯一名新建。
export function createOnboardingComputer(db, humanId, { name } = {}) {
  const pending = ownedComputers(db, humanId).find((computer) => !computer.api_key_hash);
  if (pending) return { computer: pending, reused: true };

  const preferred = typeof name === "string" ? name.trim() : "";
  let base = preferred && validComputerName(preferred) ? preferred : "my-computer";
  let candidate = base;
  for (let index = 2; getComputerByName(db, candidate); index += 1) {
    candidate = `${base}-${index}`;
    if (index > 50) fail(409, "computer_name_conflict", "unable to allocate a machine name");
  }
  const computer = createPendingComputer(db, candidate, { ownerId: humanId });
  return { computer, reused: false };
}

function uniqueChannelName(db, base, humanId) {
  let candidate = base;
  for (let index = 2; getChannelByName(db, candidate, humanId); index += 1) {
    candidate = `${base}-${index}`;
    if (index > 50) fail(409, "channel_name_conflict", "unable to allocate a channel name");
  }
  return candidate;
}

function uniqueAgentIdentity(db, spec, humanId) {
  const taken = listMembers(db, "agent", humanId);
  const nameTaken = (value) => taken.some((member) =>
    member.name.toLowerCase() === value.toLowerCase());
  const displayTaken = (value) => taken.some((member) =>
    String(member.display_name || member.name).toLowerCase() === value.toLowerCase());
  let name = spec.name;
  let displayName = spec.displayName;
  for (let index = 2; nameTaken(name) || getMemberByHandle(db, name, humanId); index += 1) {
    name = `${spec.name}-${index}`;
    if (!validUnicodeName(name)) fail(400, "invalid_agent_name", "agent name is invalid");
  }
  for (let index = 2; displayTaken(displayName); index += 1) {
    displayName = `${spec.displayName}${index}`;
  }
  return { name, displayName };
}

export function createOnboardingTemplate({ db, hub, humanId, templateKey, computerId, runtime, model }) {
  const template = TEMPLATES[templateKey];
  if (!template) fail(400, "invalid_template", "templateKey must be T1, T2 or T3");

  const stateRow = db.prepare("SELECT * FROM onboarding_state WHERE account_id=?").get(humanId);
  if (stateRow?.sample_channel_id) {
    const existing = getChannelById(db, stateRow.sample_channel_id);
    if (existing && existing.owner_id === humanId && !existing.archived_at) {
      return {
        channel: existing,
        agents: listChannelMembers(db, existing.id).filter((member) => member.kind === "agent"),
        templateKey: stateRow.template_key || templateKey,
        reused: true,
        startResult: null,
      };
    }
  }

  const computer = getComputerById(db, computerId);
  if (!computer || computer.owner_id !== humanId || isVirtualComputer(computer)) {
    fail(404, "computer_not_found", "machine does not exist or is not yours");
  }
  if (!computer.api_key_hash) fail(409, "computer_not_attached", "finish installing and binding the machine first");
  if (!computer.ready_at) fail(409, "computer_not_ready", "machine is not ready yet");

  const runtimes = parseRuntimes(computer);
  const selectedRuntime = runtime || runtimes[0];
  if (!selectedRuntime || !runtimes.includes(selectedRuntime)) {
    fail(400, "invalid_runtime", "runtime was not reported by the selected machine");
  }
  const selectedModel = typeof model === "string" && model.trim() ? model.trim() : "default";

  const created = withTransaction(db, () => {
    const agents = template.agents.map((spec) => {
      const identity = uniqueAgentIdentity(db, spec, humanId);
      return upsertMember(db, {
        kind: "agent",
        name: identity.name,
        displayName: identity.displayName,
        description: spec.description,
        runtime: selectedRuntime,
        model: selectedModel,
        computerId: computer.id,
        creatorId: humanId,
        credentialKey: `sk_agent_${crypto.randomBytes(28).toString("hex")}`,
      });
    });
    const channel = createChannel(db, {
      ownerId: humanId,
      kind: "public",
      name: uniqueChannelName(db, template.channelName, humanId),
      description: template.channelDescription,
      memberIds: [humanId, ...agents.map((agent) => agent.id)],
    });
    for (const seed of template.seeds) {
      appendMessage(db, {
        channelId: channel.id,
        senderId: agents[seed.by].id,
        senderType: "agent",
        content: seed.content,
      });
    }
    db.prepare(
      `INSERT INTO onboarding_state (account_id,sample_channel_id,template_key,updated_at)
       VALUES (?,?,?,?)
       ON CONFLICT(account_id) DO UPDATE SET
         sample_channel_id=excluded.sample_channel_id,
         template_key=excluded.template_key,
         updated_at=excluded.updated_at`,
    ).run(humanId, channel.id, template.key, now());
    return { agents, channel };
  });

  syncGeneralMembers(db, humanId);
  recordStep(db, humanId, "sample_created", now());

  let startResult = null;
  try {
    startResult = hub.startAgents(created.agents, {}, { strict: false });
  } catch (error) {
    startResult = { ok: false, sent: 0, error: error.code || error.message, results: [] };
  }

  return { ...created, templateKey: template.key, reused: false, startResult };
}
