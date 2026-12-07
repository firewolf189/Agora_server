import test from "node:test";
import assert from "node:assert/strict";
import { parseRouterConfig } from "../src/config.js";

test("router config defaults to the safe legacy mode and calibrated JEV defaults", () => {
  const result = parseRouterConfig({});
  assert.equal(result.routerMode, "legacy");
  assert.equal(result.jev.baseUrl, null);
  assert.equal(result.jev.model, "kev-latest");
  assert.equal(result.jev.timeoutMs, 500);
  assert.equal(result.jev.minProbability, 0.8);
  assert.equal(result.jev.minMargin, 0.4);
  assert.equal(result.jev.breakerFailures, 3);
  assert.equal(result.jev.breakerOpenMs, 30_000);
});

test("shadow and jev modes require an injected HTTP service URL", () => {
  for (const routerMode of ["shadow", "jev"]) {
    assert.throws(() => parseRouterConfig({ ROUTER_MODE: routerMode }), /JEV_BASE_URL is required/);
    const result = parseRouterConfig({
      ROUTER_MODE: routerMode,
      JEV_BASE_URL: "http://127.0.0.1:8009/",
      JEV_TIMEOUT_MS: "750",
      JEV_MIN_PROBABILITY: "0.85",
      JEV_MIN_MARGIN: "0.45",
    });
    assert.equal(result.routerMode, routerMode);
    assert.equal(result.jev.baseUrl, "http://127.0.0.1:8009");
    assert.equal(result.jev.timeoutMs, 750);
    assert.equal(result.jev.minProbability, 0.85);
    assert.equal(result.jev.minMargin, 0.45);
  }
});

test("router config rejects invalid modes, thresholds, timeouts, and URLs", () => {
  assert.throws(() => parseRouterConfig({ ROUTER_MODE: "automatic" }), /invalid ROUTER_MODE/);
  assert.throws(() => parseRouterConfig({ JEV_BASE_URL: "file:///tmp/jev" }), /valid HTTP URL/);
  assert.throws(() => parseRouterConfig({ JEV_TIMEOUT_MS: "0" }), /JEV_TIMEOUT_MS/);
  assert.throws(() => parseRouterConfig({ JEV_TIMEOUT_MS: "1.5" }), /JEV_TIMEOUT_MS/);
  assert.throws(() => parseRouterConfig({ JEV_MIN_PROBABILITY: "1.1" }), /JEV_MIN_PROBABILITY/);
  assert.throws(() => parseRouterConfig({ JEV_MIN_MARGIN: "-0.1" }), /JEV_MIN_MARGIN/);
  assert.throws(() => parseRouterConfig({ JEV_BREAKER_FAILURES: "0" }), /JEV_BREAKER_FAILURES/);
});

test("JEV_API_KEY is optional, trimmed, and defaults to empty (intranet kev stays header-less)", () => {
  assert.equal(parseRouterConfig({}).jev.apiKey, "");
  const result = parseRouterConfig({
    ROUTER_MODE: "jev",
    JEV_BASE_URL: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode",
    JEV_MODEL: "decision-model",
    JEV_API_KEY: "  sk-token-plan  ",
    JEV_TIMEOUT_MS: "3000",
  });
  assert.equal(result.jev.apiKey, "sk-token-plan");
  assert.equal(result.jev.model, "decision-model");
  assert.equal(result.jev.timeoutMs, 3000);
});
