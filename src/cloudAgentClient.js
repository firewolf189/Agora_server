// Devix (CloudAgent OpenAPI) REST client.
// Contract per DOC/Devix接入设计方案.md §2 (probe-verified):
//   POST /sessions {project_path, prompt, provider, model} -> {session_id}
//   POST /sessions/:id/messages {content} (async; interrupts a busy turn)
//   GET  /sessions/:id/events?after=cursor -> {events, has_more, is_processing}
//   POST /sessions/:id/stop | /clear-context; POST /workspaces {name};
//   POST /files/upload (multipart: directory + files)
import { config } from "./config.js";

export class CloudAgentApiError extends Error {
  constructor(message, { status = 0, code = "cloud_agent_request_failed", body = null } = {}) {
    super(message);
    this.name = "CloudAgentApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export function createCloudAgentClient({
  baseUrl = config.cloudAgent.baseUrl,
  token = config.cloudAgent.token,
  requestTimeoutMs = config.cloudAgent.requestTimeoutMs,
  fetchImpl = globalThis.fetch,
} = {}) {
  async function request(method, path, { body, query, timeoutMs = requestTimeoutMs } = {}) {
    if (!baseUrl || !token) {
      throw new CloudAgentApiError("cloud agent is not configured", { code: "cloud_agent_disabled" });
    }
    const isForm = typeof FormData !== "undefined" && body instanceof FormData;
    const url = new URL(baseUrl + path);
    for (const [key, value] of Object.entries(query || {})) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? (isForm ? body : JSON.stringify(body)) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new CloudAgentApiError(`cloud agent request failed: ${error.message}`, {
        code: "cloud_agent_unreachable",
      });
    }
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const code = response.status === 404 ? "cloud_agent_not_found"
        : response.status === 401 || response.status === 403 ? "cloud_agent_unauthorized"
          : "cloud_agent_request_failed";
      const detail = parsed?.message || parsed?.error || "";
      throw new CloudAgentApiError(`cloud agent HTTP ${response.status}${detail ? `: ${detail}` : ""}`, {
        status: response.status,
        code,
        body: parsed ?? text.slice(0, 500),
      });
    }
    return parsed;
  }

  return {
    request,
    listWorkspaces: () => request("GET", "/workspaces"),
    createWorkspace: (path) => request("POST", "/workspaces", { body: { name: path } }),
    createSession: ({ projectPath, prompt, provider, model }) => request("POST", "/sessions", {
      body: {
        project_path: projectPath,
        prompt,
        provider: provider || "claude",
        ...(model ? { model } : {}),
      },
    }),
    getSession: (sessionId) => request("GET", `/sessions/${encodeURIComponent(sessionId)}`),
    sendMessage: (sessionId, content) => request(
      "POST",
      `/sessions/${encodeURIComponent(sessionId)}/messages`,
      { body: { content } },
    ),
    events: (sessionId, after = 0) => request(
      "GET",
      `/sessions/${encodeURIComponent(sessionId)}/events`,
      { query: { after } },
    ),
    stop: (sessionId) => request("POST", `/sessions/${encodeURIComponent(sessionId)}/stop`),
    clearContext: (sessionId) => request("POST", `/sessions/${encodeURIComponent(sessionId)}/clear-context`),
    uploadFile: ({ path, content }) => {
      const slash = path.lastIndexOf("/");
      const directory = slash === -1 ? "" : path.slice(0, slash);
      const filename = slash === -1 ? path : path.slice(slash + 1);
      const form = new FormData();
      form.append("directory", directory);
      form.append("files", new Blob([content]), filename);
      return request("POST", "/files/upload", { body: form });
    },
  };
}