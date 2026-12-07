import test from "node:test";
import assert from "node:assert/strict";
import { detectCollectiveIntent } from "../src/collectiveIntent.js";

test("high-confidence collective requests broadcast", () => {
  for (const content of [
    "大家都介绍自己。",
    "所有 Agent 分别给出自己的方案。",
    "你们每个人都说说当前进度。",
    "请各位分别评审一下这个设计。",
    "Everyone, please introduce yourself.",
    "All agents, share your progress.",
  ]) assert.equal(detectCollectiveIntent(content).collective, true, content);
});

test("ambiguous, negated, and indirect collective language stays single-recipient", () => {
  for (const content of [
    "谁有空帮我看一下？",
    "有人来接手这个任务吗？",
    "大家不用回复。",
    "你把这个结果告诉大家。",
    "你觉得大家会怎么看？",
    "帮我选一个合适的 Agent。",
    "大家好",
    "Tell everyone the result.",
  ]) assert.equal(detectCollectiveIntent(content).collective, false, content);
});
