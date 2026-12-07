function routePrompt(candidates, owner) {
  const lines = [
    "Select exactly one option as the best recipient for the user's latest message in state.",
    "Choose owner only for a continuous follow-up; choose none when no single expert is clear.",
    "Use the agents' real names and descriptions. Do not invent capabilities.",
    "",
    "Options:",
  ];
  for (const candidate of candidates) {
    lines.push(`${candidate.id}: ${candidate.displayName || candidate.name}; ${candidate.description || "No description provided"}`);
  }
  if (owner) lines.push(`owner: Continue with ${owner.displayName || owner.name}, the current conversation owner.`);
  lines.push("none: No clear single expert or recipient.");
  return lines.join("\n");
}

function findQuestionResult(payload, questionId) {
  const containers = [payload, payload?.data, payload?.result, payload?.results, payload?.answers];
  for (const container of containers) {
    if (!container || typeof container !== "object") continue;
    if (container[questionId]) return container[questionId];
    if (container.question_id === questionId || container.id === questionId) return container;
    if (Array.isArray(container)) {
      const found = container.find((item) => item?.question_id === questionId || item?.id === questionId);
      if (found) return found;
    }
  }
  return null;
}

function normalizeProbabilities(raw) {
  if (!raw || typeof raw !== "object") return null;
  const entries = Array.isArray(raw)
    ? raw.map((item) => [item?.key ?? item?.option_id ?? item?.id ?? item?.option, item?.probability ?? item?.prob ?? item?.score])
    : Object.entries(raw);
  const result = {};
  for (const [key, value] of entries) {
    const probability = Number(value);
    if (typeof key !== "string" || !Number.isFinite(probability) || probability < 0 || probability > 1) return null;
    result[key] = probability;
  }
  return Object.keys(result).length ? result : null;
}

export function adjudicateJevResponse(payload, {
  questionId,
  allowedKeys,
  ownerId = null,
  minProbability,
  minMargin,
}) {
  const result = findQuestionResult(payload, questionId);
  if (!result || typeof result !== "object") return { technicalFailure: true, reason: "invalid_response" };
  const probabilities = normalizeProbabilities(result.probabilities || result.probs);
  if (!probabilities) return { technicalFailure: true, reason: "invalid_probabilities" };
  const allowed = new Set(allowedKeys);
  if (Object.keys(probabilities).some((key) => !allowed.has(key))) {
    return { technicalFailure: true, accepted: false, reason: "unknown_option" };
  }
  if (allowedKeys.some((key) => !Object.hasOwn(probabilities, key))) {
    return { technicalFailure: true, accepted: false, reason: "invalid_probabilities" };
  }
  const ranked = Object.entries(probabilities).sort((a, b) => b[1] - a[1]);
  const [topKey, top1] = ranked[0];
  const top2 = ranked[1]?.[1] || 0;
  const margin = top1 - top2;
  const choice = result.choice ?? result.selected ?? result.answer;
  const base = { technicalFailure: false, choice, topKey, top1, top2, margin, probabilities };
  if (choice !== topKey || !allowed.has(choice)) return { ...base, accepted: false, reason: "choice_mismatch" };
  if (top1 < minProbability || margin < minMargin) return { ...base, accepted: false, reason: "low_confidence" };
  if (choice === "none") return { ...base, accepted: false, reason: "none" };
  return {
    ...base,
    accepted: true,
    kind: choice === "owner" ? "owner" : "agent",
    agentId: choice === "owner" ? ownerId : choice,
    reason: choice === "owner" ? "jev_owner" : "jev_expert",
  };
}

export function buildJevChoiceQuestion({
  questionId = "route",
  message,
  candidates,
  owner = null,
  context = [],
}) {
  const options = Object.fromEntries(candidates.map((candidate) => [
    candidate.id,
    `${candidate.displayName || candidate.name}: ${candidate.description || "No description provided"}`,
  ]));
  if (owner) options.owner = `Continue with ${owner.displayName || owner.name}, the current conversation owner`;
  options.none = "No clear single expert or recipient";
  return {
    questionId,
    allowedKeys: Object.keys(options),
    request: {
      state: [
        ...context.slice(-3).map((item) => `Context: ${item}`),
        `Latest message: ${message}`,
      ].join("\n"),
      questions: {
        [questionId]: {
          type: "choice",
          instructions: routePrompt(candidates, owner),
          criteria: options,
        },
      },
    },
  };
}

export function adjudicateJevPermutationResponse(payload, options) {
  const { questionId, allowedKeys } = options;
  if (!Array.isArray(payload?.runs) || payload.runs.length === 0) {
    return { technicalFailure: true, accepted: false, reason: "invalid_response" };
  }
  const totals = Object.fromEntries(allowedKeys.map((key) => [key, 0]));
  const choiceDistribution = {};
  const inferenceLatencies = [];
  for (const run of payload.runs) {
    const checked = adjudicateJevResponse({ answers: { [questionId]: run } }, options);
    if (checked.technicalFailure || checked.reason === "choice_mismatch") return checked;
    for (const key of allowedKeys) totals[key] += checked.probabilities[key];
    choiceDistribution[checked.choice] = (choiceDistribution[checked.choice] || 0) + 1;
    if (Number.isFinite(Number(run.latency_ms))) inferenceLatencies.push(Number(run.latency_ms));
  }
  const probabilities = Object.fromEntries(Object.entries(totals).map(([key, total]) => [
    key,
    total / payload.runs.length,
  ]));
  const topKey = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0][0];
  const aggregated = adjudicateJevResponse({
    answers: { [questionId]: { choice: topKey, probabilities } },
  }, options);
  const spread = Object.values(payload.spread || {}).map(Number).filter(Number.isFinite);
  return {
    ...aggregated,
    orderStable: typeof payload.argmax_stable === "boolean" ? payload.argmax_stable : null,
    runCount: payload.runs.length,
    choiceDistribution,
    maxSpread: spread.length ? Math.max(...spread) : null,
    inferenceLatencies,
  };
}

export function createJevClient({
  baseUrl,
  model = "kev-latest",
  // 公网 System One 服务（如百炼 decision-model）的 API Key；配置后以 Bearer 头
  // 发送。内网 kev 免鉴权，缺省空串不发头，请求形态与旧版逐字节一致。
  apiKey = "",
  timeoutMs = 500,
  minProbability = 0.8,
  minMargin = 0.4,
  fetchImpl = fetch,
}) {
  return {
    async classify({ message, candidates, owner = null, context = [] }) {
      const attempt = async (ctx) => {
        const { questionId, allowedKeys, request } = buildJevChoiceQuestion({
          message, candidates, owner, context: ctx,
        });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let response;
        try {
          response = await fetchImpl(`${baseUrl}/v1/systemone`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
            },
            body: JSON.stringify({ model, ...request }),
            signal: controller.signal,
          });
        } catch (error) {
          return { failure: { technicalFailure: true, reason: error.name === "AbortError" ? "timeout" : "connection_failed" } };
        } finally {
          clearTimeout(timer);
        }
        if (!response.ok) return { failure: { technicalFailure: true, reason: "http_error", status: response.status } };
        let payload;
        try {
          payload = await response.json();
        } catch {
          return { failure: { technicalFailure: true, reason: "invalid_json" } };
        }
        return { questionId, allowedKeys, payload };
      };
      // JEV systemone 间歇性 500（实测同一最简请求亦随机 500/200，单发失败率约
      // 一半，疑似多 worker 其一损坏），带多条 context 时失败率更高。5xx/超时
      // 按 [全context, 空context×3] 阶梯最多 4 次（间隔 100ms；500 约 100ms 即
      // 返回，重试成本低），避免路由落入 awaiting_selection 后 Agent 永不唤醒、
      // 消息积压等人工选派。4xx/连接失败不重试。
      const ladder = context.length ? [context, [], [], []] : [context, context, context, context];
      const retryable = (failure) => (failure?.reason === "http_error" && failure.status >= 500) || failure?.reason === "timeout";
      let result;
      for (let i = 0; i < ladder.length; i += 1) {
        result = await attempt(ladder[i]);
        if (!retryable(result.failure)) break;
        if (i < ladder.length - 1) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (result.failure) return result.failure;
      return adjudicateJevResponse(result.payload, {
        questionId: result.questionId,
        allowedKeys: result.allowedKeys,
        ownerId: owner?.id || null,
        minProbability,
        minMargin,
      });
    },
  };
}
