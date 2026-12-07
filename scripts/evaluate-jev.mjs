#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import {
  adjudicateJevPermutationResponse,
  adjudicateJevResponse,
  buildJevChoiceQuestion,
} from "../src/jevClient.js";

const [fixturePath, outputPath] = process.argv.slice(2);
if (!fixturePath || !process.env.JEV_BASE_URL) {
  console.error("Usage: JEV_BASE_URL=http://... node scripts/evaluate-jev.mjs cases.json [result.json]");
  process.exit(2);
}
const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
if (!Array.isArray(fixture.cases) || !fixture.cases.length) throw new Error("fixture.cases must be non-empty");
const permutations = Number(fixture.permutations || 6);
const results = [];
const selectedCases = process.env.JEV_EVAL_CASE
  ? fixture.cases.filter((item) => item.id === process.env.JEV_EVAL_CASE)
  : fixture.cases;
if (!selectedCases.length) throw new Error(`unknown fixture case: ${process.env.JEV_EVAL_CASE}`);

function percentile(values, quantile) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * quantile))]);
}

const minProbability = Number(process.env.JEV_MIN_PROBABILITY || 0.8);
const minMargin = Number(process.env.JEV_MIN_MARGIN || 0.4);
const online = process.env.JEV_EVAL_MODE === "online";
for (const item of selectedCases) {
  const startedAt = performance.now();
  const candidates = [...(item.candidates || fixture.candidates)].sort((a, b) => a.id.localeCompare(b.id));
  const owner = candidates.find((candidate) => candidate.id === item.ownerId) || null;
  const { allowedKeys, request } = buildJevChoiceQuestion({
    questionId: item.id,
    message: item.question,
    candidates,
    owner,
    context: item.context || [],
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(process.env.JEV_EVAL_TIMEOUT_MS || 30_000));
  let adjudicated;
  let raw = null;
  try {
    const response = await fetch(`${process.env.JEV_BASE_URL.replace(/\/+$/, "")}/v1/systemone${online ? "" : "/permute"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(online ? {
        model: process.env.JEV_MODEL || "kev-latest",
        ...request,
      } : {
        request: { model: process.env.JEV_MODEL || "kev-latest", ...request },
        question: item.id,
        permutations,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      raw = await response.text();
      adjudicated = {
        technicalFailure: true,
        accepted: false,
        reason: "http_error",
        status: response.status,
      };
    } else {
      raw = await response.json();
      const adjudicationOptions = {
        questionId: item.id,
        allowedKeys,
        ownerId: owner?.id || null,
        minProbability,
        minMargin,
      };
      adjudicated = online
        ? adjudicateJevResponse(raw, adjudicationOptions)
        : adjudicateJevPermutationResponse(raw, adjudicationOptions);
      if (online && Number.isFinite(Number(raw.latency_ms))) {
        adjudicated.inferenceLatencies = [Number(raw.latency_ms)];
      }
    }
  } catch (error) {
    adjudicated = {
      technicalFailure: true,
      accepted: false,
      reason: error.name === "AbortError" ? "timeout" : "connection_failed",
    };
  } finally {
    clearTimeout(timer);
  }
  const correct = item.expectedAgentId === null
    ? !adjudicated.accepted && adjudicated.topKey === "none"
    : adjudicated.accepted && adjudicated.agentId === item.expectedAgentId;
  results.push({
    id: item.id,
    expectedAgentId: item.expectedAgentId,
    correct,
    latencyMs: Math.round(performance.now() - startedAt),
    ...adjudicated,
    raw,
  });
}

const passed = results.filter((result) => result.correct).length;
const ratio = (count) => count / results.length;
const inferenceLatencies = results.flatMap((result) => result.inferenceLatencies || []);
const orderStabilitySamples = results.filter((result) => typeof result.orderStable === "boolean");
const summary = {
  total: results.length,
  passed,
  passRate: ratio(passed),
  misrouteRate: ratio(results.filter((result) => result.accepted && !result.correct).length),
  noneRate: ratio(results.filter((result) => result.topKey === "none").length),
  lowConfidenceRate: ratio(results.filter((result) => ["low_confidence", "choice_mismatch"].includes(result.reason)).length),
  technicalFailureRate: ratio(results.filter((result) => result.technicalFailure).length),
  fallbackRate: ratio(results.filter((result) => !result.accepted).length),
  orderStabilityRate: orderStabilitySamples.length
    ? orderStabilitySamples.filter((result) => result.orderStable).length / orderStabilitySamples.length
    : null,
  orderStabilitySamples: orderStabilitySamples.length,
  averageLatencyMs: Math.round(results.reduce((sum, result) => sum + result.latencyMs, 0) / results.length),
  p95RequestLatencyMs: percentile(results.map((result) => result.latencyMs), 0.95),
  averageInferenceLatencyMs: inferenceLatencies.length
    ? Math.round(inferenceLatencies.reduce((sum, value) => sum + value, 0) / inferenceLatencies.length)
    : null,
  p95InferenceLatencyMs: percentile(inferenceLatencies, 0.95),
};
const gates = {
  minPassRate: Number(process.env.JEV_EVAL_MIN_PASS_RATE || 1),
  maxMisrouteRate: Number(process.env.JEV_EVAL_MAX_MISROUTE_RATE || 0),
  maxTechnicalFailureRate: Number(process.env.JEV_EVAL_MAX_TECHNICAL_FAILURE_RATE || 0),
  minOrderStabilityRate: Number(process.env.JEV_EVAL_MIN_ORDER_STABILITY_RATE || 1),
  maxP95InferenceLatencyMs: Number(process.env.JEV_EVAL_MAX_P95_INFERENCE_MS || 500),
};
const gateResults = {
  passRate: summary.passRate >= gates.minPassRate,
  misrouteRate: summary.misrouteRate <= gates.maxMisrouteRate,
  technicalFailureRate: summary.technicalFailureRate <= gates.maxTechnicalFailureRate,
  orderStabilityRate: online || (summary.orderStabilityRate !== null
    && summary.orderStabilityRate >= gates.minOrderStabilityRate),
  inferenceLatency: summary.p95InferenceLatencyMs !== null
    && summary.p95InferenceLatencyMs <= gates.maxP95InferenceLatencyMs,
};
const report = {
  generatedAt: new Date().toISOString(),
  mode: online ? "online" : "permute",
  model: process.env.JEV_MODEL || "kev-latest",
  permutations,
  thresholds: { minProbability, minMargin },
  ...summary,
  gates,
  gateResults,
  acceptancePassed: Object.values(gateResults).every(Boolean),
  results,
};
const serialized = JSON.stringify(report, null, 2);
if (outputPath) {
  await writeFile(outputPath, `${serialized}\n`, "utf8");
  console.log(JSON.stringify({
    outputPath,
    ...summary,
    gates,
    gateResults,
    acceptancePassed: report.acceptancePassed,
  }, null, 2));
} else {
  console.log(serialized);
}
if (!report.acceptancePassed) process.exitCode = 1;
