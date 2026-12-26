import test from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_ERROR_CATEGORIES,
  classifyModelError,
  classifyModelEvidence,
  modelErrorRetryable,
} from "../src/modelErrors.js";

const cases = [
  // [raw detail, expected category]
  ["400 data_inspection_failed", "model_rejected"],
  ["content_filter_result: true", "model_rejected"],
  ["sensitive word detected", "model_rejected"],
  ["输入包含敏感内容，已被拦截", "model_rejected"],
  ["invalid_api_key", "model_auth"],
  ["authentication failed (401)", "model_auth"],
  ["permission denied", "model_auth"],
  ["凭证无效", "model_auth"],
  ["rate limit exceeded", "model_quota"],
  ["insufficient quota 429", "model_quota"],
  ["throttled: too many requests", "model_quota"],
  ["配额不足", "model_quota"],
  ["upstream request timeout", "model_transient"],
  ["502 Bad Gateway", "model_transient"],
  ["service unavailable 503", "model_transient"],
  ["暂时繁忙，请稍后重试", "model_transient"],
  ["", "model_unknown"],
  [null, "model_unknown"],
  ["some random unrelated text", "model_unknown"],
];

test("classifyModelError maps raw model-API error text to readable categories", () => {
  for (const [raw, expected] of cases) {
    const result = classifyModelError(raw);
    assert.equal(result.category, expected, `raw=${JSON.stringify(raw)}`);
  }
  // Every result is a known category with a code.
  const result = classifyModelError("502 Bad Gateway");
  assert.ok(MODEL_ERROR_CATEGORIES.includes(result.category));
  assert.equal(typeof result.code, "string");
});

test("classifyModelError prefers rejection over auth/quota/transient overlap", () => {
  // A message could contain several signals; content-safety wins because
  // re-sending the same content will fail again regardless of tokens.
  assert.equal(classifyModelError("data_inspection_failed 401").category, "model_rejected");
  assert.equal(classifyModelError("rate limit 403").category, "model_auth");
  assert.equal(classifyModelError("429 quota exceeded").category, "model_quota");
});

test("classifyModelEvidence merges multiple evidence strings, first non-unknown wins", () => {
  assert.equal(classifyModelEvidence("quota exceeded", "data_inspection_failed").category, "model_quota");
  assert.equal(classifyModelEvidence("", "502 gateway").category, "model_transient");
  assert.equal(classifyModelEvidence("nothing useful", "also nothing").category, "model_unknown");
  assert.equal(classifyModelEvidence("data_inspection_failed", "rate limit").category, "model_rejected");
});

test("modelErrorRetryable gates auto-recovery decisions", () => {
  assert.equal(modelErrorRetryable("model_quota"), true);
  assert.equal(modelErrorRetryable("model_transient"), true);
  assert.equal(modelErrorRetryable("model_rejected"), false);
  assert.equal(modelErrorRetryable("model_auth"), false);
  assert.equal(modelErrorRetryable("model_unknown"), false);
});