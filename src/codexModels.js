import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseTomlString(value) {
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  return null;
}

function assignmentString(line, key) {
  const match = line.match(new RegExp(`^\\s*${key}\\s*=\\s*("(?:[^"\\\\]|\\\\.)*"|'[^']*')\\s*(?:#.*)?$`));
  return match ? parseTomlString(match[1]) : null;
}

function modelIdFromSection(section) {
  if (!section.startsWith("models.")) return null;
  const rawKey = section.slice("models.".length).trim();
  if (!rawKey) return null;
  if (rawKey.startsWith('"') || rawKey.startsWith("'")) return parseTomlString(rawKey)?.trim() || null;
  return rawKey;
}

export function parseCodexModelsConfig(raw) {
  if (typeof raw !== "string") return null;
  const models = [];
  const byId = new Map();
  let defaultModel = null;
  let currentModel = null;
  let inRoot = true;

  for (const line of raw.split(/\r?\n/)) {
    const sectionMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (sectionMatch) {
      inRoot = false;
      currentModel = null;
      const id = modelIdFromSection(sectionMatch[1].trim());
      if (!id) continue;
      currentModel = byId.get(id);
      if (!currentModel) {
        currentModel = { id, label: id, verified: "launchable" };
        byId.set(id, currentModel);
        models.push(currentModel);
      }
      continue;
    }

    if (inRoot) {
      defaultModel = assignmentString(line, "model") || defaultModel;
      continue;
    }
    if (!currentModel) continue;
    const name = assignmentString(line, "name");
    if (name?.trim()) currentModel.label = name.trim();
  }

  if (defaultModel && !byId.has(defaultModel)) {
    const model = { id: defaultModel, label: defaultModel, verified: "launchable" };
    byId.set(defaultModel, model);
    models.push(model);
  }
  if (models.length === 0) return null;
  for (const model of models) model.default = model.id === defaultModel;
  return { models, default: defaultModel };
}

export function readCodexModels(configPath = path.join(os.homedir(), ".codex", "config.toml")) {
  try {
    return parseCodexModelsConfig(fs.readFileSync(configPath, "utf8"));
  } catch {
    return null;
  }
}
