import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCodexModelsConfig, readCodexModels } from "../src/codexModels.js";
import { config } from "../src/config.js";
import { createApp } from "../src/index.js";
import { adminToken } from "./authHelper.js";

const CONFIG_FIXTURE = `
model_provider = "bailian"
model = "deepseek-v4-flash-0731"
model_reasoning_effort = "medium"

[models."qwen3.8:27b"]
provider = "ollama120"
name = "qwen3.8:27b (远程 Ollama Q4)"

[models.qwen3.8-max]
provider = "bailian"
name = "qwen3.8-max (百炼)"

[models.qwen-plus]
provider = "bailian"
name = "qwen-plus (百炼·快)"

[models.deepseek-v4-flash-0731]
provider = "bailian"
name = "deepseek-v4-flash (百炼)"
`;

test("Codex config supplies declared models, labels, and the root default", () => {
  const result = parseCodexModelsConfig(CONFIG_FIXTURE);
  assert.deepEqual(result.models.map((model) => model.id), [
    "qwen3.8:27b",
    "qwen3.8-max",
    "qwen-plus",
    "deepseek-v4-flash-0731",
  ]);
  assert.deepEqual(result.models.map((model) => model.label), [
    "qwen3.8:27b (远程 Ollama Q4)",
    "qwen3.8-max (百炼)",
    "qwen-plus (百炼·快)",
    "deepseek-v4-flash (百炼)",
  ]);
  assert.equal(result.default, "deepseek-v4-flash-0731");
  assert.equal(result.models.find((model) => model.id === result.default).default, true);
  assert.ok(result.models.every((model) => model.verified === "launchable"));
  assert.equal(parseCodexModelsConfig('model = "only-default"').models[0].id, "only-default");
  assert.equal(parseCodexModelsConfig("[model_providers.bailian]\nname = \"provider\""), null);
});

test("local Codex model API reads config and missing config falls back cleanly", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "raft-codex-models-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, "config.toml");
  fs.writeFileSync(configPath, CONFIG_FIXTURE);
  assert.equal(readCodexModels(path.join(directory, "missing.toml")), null);

  const app = createApp({ dbPath: ":memory:", codexConfigPath: configPath });
  t.after(() => app.close());
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", resolve);
  });
  app.db.prepare("UPDATE computer SET runtimes_json=? WHERE id=?")
    .run(JSON.stringify(["codex", "pi"]), config.machineId);
  const response = await fetch(
    `http://127.0.0.1:${app.server.address().port}/api/computers/${config.machineId}/runtimes/codex/models`,
    { headers: { Authorization: `Bearer ${adminToken(app)}` } },
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.outcome.kind, "live");
  assert.equal(body.default, "deepseek-v4-flash-0731");
  assert.deepEqual(body.models.map((model) => model.id), [
    "qwen3.8:27b",
    "qwen3.8-max",
    "qwen-plus",
    "deepseek-v4-flash-0731",
  ]);
});
