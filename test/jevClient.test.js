import test from "node:test";
import assert from "node:assert/strict";
import {
  adjudicateJevPermutationResponse,
  adjudicateJevResponse,
  createJevClient,
} from "../src/jevClient.js";
import { createCircuitBreaker } from "../src/circuitBreaker.js";

const options = { questionId: "route", allowedKeys: ["a", "b", "none"], ownerId: "a", minProbability: 0.8, minMargin: 0.4 };
const ownerOptions = { ...options, allowedKeys: ["a", "b", "owner", "none"] };

test("JEV accepts only a consistent high-confidence argmax", () => {
  const accepted = adjudicateJevResponse({ route: { choice: "b", probabilities: { a: 0.05, b: 0.9, none: 0.05 } } }, options);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.agentId, "b");
  assert.equal(accepted.margin, 0.85);
  assert.equal(adjudicateJevResponse({ route: { choice: "a", probabilities: { a: 0.05, b: 0.9, none: 0.05 } } }, options).reason, "choice_mismatch");
  assert.equal(adjudicateJevResponse({ route: { choice: "b", probabilities: { a: 0.3, b: 0.7, none: 0 } } }, options).reason, "low_confidence");
  assert.equal(adjudicateJevResponse({ route: { choice: "owner", probabilities: { owner: 0.95, a: 0.05, b: 0, none: 0 } } }, ownerOptions).agentId, "a");
  assert.equal(adjudicateJevResponse({ route: { choice: "none", probabilities: { none: 1, a: 0, b: 0 } } }, options).accepted, false);
  assert.equal(adjudicateJevResponse({ route: { choice: "a", probabilities: { a: 1 } } }, options).reason, "invalid_probabilities");
});

test("JEV permutation evaluation aggregates every run instead of trusting one choice", () => {
  const result = adjudicateJevPermutationResponse({
    argmax_stable: true,
    spread: { a: 0.1, b: 0.1, none: 0 },
    runs: [
      { choice: "b", probabilities: { a: 0.05, b: 0.9, none: 0.05 }, latency_ms: 100 },
      { choice: "b", probabilities: { a: 0.15, b: 0.8, none: 0.05 }, latency_ms: 140 },
    ],
  }, options);
  assert.equal(result.accepted, true);
  assert.equal(result.agentId, "b");
  assert.equal(result.top1, 0.8500000000000001);
  assert.equal(result.runCount, 2);
  assert.equal(result.orderStable, true);
  assert.deepEqual(result.choiceDistribution, { b: 2 });
  assert.deepEqual(result.inferenceLatencies, [100, 140]);
  assert.equal(adjudicateJevPermutationResponse({ runs: [] }, options).reason, "invalid_response");
});

test("JEV client performs one bounded request and validates the response", async () => {
  let calls = 0;
  let body;
  const client = createJevClient({
    baseUrl: "http://jev.test",
    fetchImpl: async (url, init) => {
      calls += 1;
      body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ answers: { route: { type: "choice", choice: "a", probabilities: { a: 0.95, b: 0.04, none: 0.01 } } } }) };
    },
  });
  const result = await client.classify({ message: "hello", candidates: [{ id: "a", name: "a" }, { id: "b", name: "b" }] });
  assert.equal(result.accepted, true);
  assert.equal(calls, 1);
  assert.equal(body.model, "kev-latest");
  assert.match(body.state, /Latest message: hello/);
  assert.equal(body.questions.route.type, "choice");
  assert.match(body.questions.route.instructions, /Select exactly one option/);
  assert.deepEqual(Object.keys(body.questions.route.criteria), ["a", "b", "none"]);
});

test("JEV client sends Bearer auth only when apiKey is configured", async () => {
  const okPayload = { answers: { route: { type: "choice", choice: "a", probabilities: { a: 0.95, b: 0.04, none: 0.01 } } } };
  const seen = [];
  const candidates = [{ id: "a", name: "a" }, { id: "b", name: "b" }];
  // 百炼 decision-model 形态：apiKey 配置后必须带 Bearer 头，URL 仍是 baseUrl + /v1/systemone
  const authed = createJevClient({
    baseUrl: "https://bailian.test/compatible-mode",
    model: "decision-model",
    apiKey: "sk-test",
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, json: async () => okPayload };
    },
  });
  const result = await authed.classify({ message: "hello", candidates });
  assert.equal(result.accepted, true);
  assert.equal(seen[0].url, "https://bailian.test/compatible-mode/v1/systemone");
  assert.equal(seen[0].headers.Authorization, "Bearer sk-test");
  assert.equal(seen[0].body.model, "decision-model");
  // 内网 kev 形态：未配置 apiKey 时绝不发 Authorization 头（A 机契约不变）
  const bare = createJevClient({
    baseUrl: "http://jev.test",
    fetchImpl: async (_url, init) => {
      seen.push({ headers: init.headers });
      return { ok: true, json: async () => okPayload };
    },
  });
  await bare.classify({ message: "hello", candidates });
  assert.equal(Object.hasOwn(seen[1].headers, "Authorization"), false);
});

test("JEV timeouts retry within the bounded ladder; connection errors do not", async () => {
  let calls = 0;
  const client = createJevClient({
    baseUrl: "http://jev.test",
    timeoutMs: 5,
    fetchImpl: (_url, { signal }) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    },
  });
  assert.equal((await client.classify({ message: "hello", candidates: [] })).reason, "timeout");
  assert.equal(calls, 4);
  let offlineCalls = 0;
  const offline = createJevClient({
    baseUrl: "http://jev.test",
    fetchImpl: async () => { offlineCalls += 1; throw new Error("offline"); },
  });
  assert.equal((await offline.classify({ message: "hello", candidates: [] })).reason, "connection_failed");
  assert.equal(offlineCalls, 1);
});

test("JEV timeout then success recovers on retry", async () => {
  let calls = 0;
  const client = createJevClient({
    baseUrl: "http://jev.test",
    timeoutMs: 5,
    fetchImpl: (_url, { signal }) => {
      calls += 1;
      if (calls === 1) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ answers: { route: { type: "choice", choice: "a", probabilities: { a: 0.95, b: 0.04, none: 0.01 } } } }) });
    },
  });
  const result = await client.classify({ message: "hello", candidates: [{ id: "a", name: "a" }, { id: "b", name: "b" }] });
  assert.equal(result.accepted, true);
  assert.equal(calls, 2);
});

test("HTTP, JSON, and connection failures are classified as technical failures", async () => {
  const http = createJevClient({ baseUrl: "http://jev.test", fetchImpl: async () => ({ ok: false, status: 500 }) });
  assert.deepEqual(await http.classify({ message: "x", candidates: [] }), { technicalFailure: true, reason: "http_error", status: 500 });
  const invalid = createJevClient({ baseUrl: "http://jev.test", fetchImpl: async () => ({ ok: true, json: async () => { throw new Error("bad json"); } }) });
  assert.equal((await invalid.classify({ message: "x", candidates: [] })).reason, "invalid_json");
  const offline = createJevClient({ baseUrl: "http://jev.test", fetchImpl: async () => { throw new Error("offline"); } });
  assert.equal((await offline.classify({ message: "x", candidates: [] })).reason, "connection_failed");
});

test("JEV 5xx with context degrades to one empty-context retry", async () => {
  const bodies = [];
  const client = createJevClient({
    baseUrl: "http://jev.test",
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      // 模拟 JEV systemone 缺陷：带 Context 行即 500，空 context 恒 200。
      if (bodies.length === 1) return { ok: false, status: 500 };
      return { ok: true, json: async () => ({ answers: { route: { type: "choice", choice: "a", probabilities: { a: 0.95, b: 0.04, none: 0.01 } } } }) };
    },
  });
  const result = await client.classify({
    message: "请帮我修复登录 bug",
    candidates: [{ id: "a", name: "a" }, { id: "b", name: "b" }],
    context: ["历史消息一", "历史消息二", "历史消息三"],
  });
  assert.equal(result.accepted, true);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0].state, /Context: 历史消息一/);
  assert.doesNotMatch(bodies[1].state, /Context:/);
});

test("JEV 4xx does not retry; persistent 5xx is bounded to four attempts", async () => {
  let calls = 0;
  const notFound = createJevClient({
    baseUrl: "http://jev.test",
    fetchImpl: async () => { calls += 1; return { ok: false, status: 404 }; },
  });
  assert.equal((await notFound.classify({ message: "x", candidates: [], context: ["c"] })).reason, "http_error");
  assert.equal(calls, 1);
  calls = 0;
  const bare = createJevClient({
    baseUrl: "http://jev.test",
    fetchImpl: async () => { calls += 1; return { ok: false, status: 500 }; },
  });
  assert.equal((await bare.classify({ message: "x", candidates: [] })).reason, "http_error");
  assert.equal(calls, 4);
  calls = 0;
  const stillBroken = createJevClient({
    baseUrl: "http://jev.test",
    fetchImpl: async () => { calls += 1; return { ok: false, status: 500 }; },
  });
  assert.equal((await stillBroken.classify({ message: "x", candidates: [], context: ["c"] })).reason, "http_error");
  assert.equal(calls, 4);
});

test("JEV intermittent 500 recovers within the retry ladder", async () => {
  let calls = 0;
  const client = createJevClient({
    baseUrl: "http://jev.test",
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) return { ok: false, status: 500 };
      return { ok: true, json: async () => ({ answers: { route: { type: "choice", choice: "a", probabilities: { a: 0.95, b: 0.04, none: 0.01 } } } }) };
    },
  });
  const result = await client.classify({ message: "请帮我修复登录 bug", candidates: [{ id: "a", name: "a" }, { id: "b", name: "b" }], context: ["历史消息一", "历史消息二"] });
  assert.equal(result.accepted, true);
  assert.equal(calls, 3);
});

test("circuit breaker opens, permits one half-open probe, and closes on success", () => {
  let time = 0;
  const breaker = createCircuitBreaker({ failures: 2, openMs: 100, clock: () => time });
  assert.equal(breaker.beforeRequest(), true);
  breaker.failure();
  assert.equal(breaker.state(), "CLOSED");
  breaker.failure();
  assert.equal(breaker.state(), "OPEN");
  assert.equal(breaker.beforeRequest(), false);
  time = 101;
  assert.equal(breaker.beforeRequest(), true);
  assert.equal(breaker.beforeRequest(), false);
  breaker.success();
  assert.equal(breaker.state(), "CLOSED");
  assert.equal(breaker.beforeRequest(), true);
});
