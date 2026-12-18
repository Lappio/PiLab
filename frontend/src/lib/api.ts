import type {
  ArtifactRecord,
  Profile,
  ChatMessage,
  BackendHealth,
  ExperimentEntry,
  PickDirectoryResponse,
  PlanDocument,
  ProvidersStateResponse,
  RunMetricsSnapshot,
} from "./types";

export const BACKEND_URL = (
  process.env.NEXT_PUBLIC_BACKEND_URL || "http://127.0.0.1:3001"
).replace(/\/+$/, "");

export async function fetchBackendHealth(): Promise<BackendHealth | null> {
  try {
    const resp = await fetch(`${BACKEND_URL}/api/health`, {
      cache: "no-store",
    });
    if (!resp.ok) return null;
    return (await resp.json()) as BackendHealth;
  } catch {
    return null;
  }
}

export async function fetchProvidersState(): Promise<ProvidersStateResponse> {
  const resp = await fetch(`${BACKEND_URL}/api/settings/providers`, {
    cache: "no-store",
  });
  if (!resp.ok) {
    throw new Error(`Failed to load providers (${resp.status}): ${await resp.text()}`);
  }
  return (await resp.json()) as ProvidersStateResponse;
}

export async function saveProviderConfig(params: {
  providerId: string;
  apiKey?: string;
  modelId?: string;
  baseUrl?: string;
  apiProtocol?: string;
  setAsDefault?: boolean;
}): Promise<ProvidersStateResponse> {
  const resp = await fetch(`${BACKEND_URL}/api/settings/providers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    let msg = errText;
    try {
      const parsed = JSON.parse(errText) as { error?: string };
      if (parsed.error) msg = parsed.error;
    } catch {
      // keep raw text
    }
    throw new Error(msg || `Save failed (${resp.status})`);
  }
  return (await resp.json()) as ProvidersStateResponse;
}

export async function removeProviderCredential(
  providerId: string
): Promise<ProvidersStateResponse> {
  const resp = await fetch(
    `${BACKEND_URL}/api/settings/providers/${encodeURIComponent(providerId)}`,
    { method: "DELETE" }
  );
  if (!resp.ok) {
    throw new Error(`Failed to disconnect provider (${resp.status}): ${await resp.text()}`);
  }
  return (await resp.json()) as ProvidersStateResponse;
}

export function capabilities(mode: Profile) {
  return {
    enableCustomTools: mode === "full" || mode === "tools-only",
    enableSkills: mode === "full" || mode === "skills-only",
  };
}

export async function pickLocalDirectory(
  prompt?: string
): Promise<PickDirectoryResponse> {
  try {
    const resp = await fetch(`${BACKEND_URL}/api/system/pick-directory`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(prompt ? { prompt } : {}),
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return {
        path: null,
        cancelled: false,
        supported: false,
        error: errText || `Directory picker request failed (${resp.status})`,
      };
    }
    return (await resp.json()) as PickDirectoryResponse;
  } catch (err) {
    return {
      path: null,
      cancelled: false,
      supported: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listSavedSessions(): Promise<{
  sessionId: string; title?: string; updatedAt: string; mode: Profile; workspaceDir: string;
}[]> {
  const response = await fetch(BACKEND_URL + "/api/sessions?history=1", { cache: "no-store" });
  if (!response.ok) throw new Error("无法加载历史会话");
  return (await response.json()).sessions;
}

export async function createBackendSession(params: {
  sessionId?: string;
  workspaceDir?: string;
  provider?: string;
  model?: string;
  enableCustomTools?: boolean;
  enableSkills?: boolean;
}): Promise<{
  sessionId: string;
  workspaceDir: string;
  metricsDir: string;
  activeTools: string[];
  activeSkills: string[];
}> {
  const resp = await fetch(`${BACKEND_URL}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  if (!resp.ok) {
    throw new Error(`创建会话失败 (${resp.status}): ${await resp.text()}`);
  }
  return resp.json();
}

export type UploadConflictPolicy = "reject" | "rename" | "overwrite";

export type UploadResolution = "created" | "renamed" | "overwritten";

export type UploadErrorCode = "EMPTY_FILE" | "FILE_EXISTS" | (string & {});

export interface UploadSessionFileOptions {
  workspaceDir?: string;
  conflict?: UploadConflictPolicy;
  signal?: AbortSignal;
}

export interface UploadSessionFileResponse {
  filename: string;
  originalFilename?: string;
  resolution?: UploadResolution;
  size_bytes: number;
  workspaceDir: string;
}

export class UploadFileError extends Error {
  readonly status: number;
  readonly code?: UploadErrorCode;
  readonly filename?: string;
  readonly suggestedFilename?: string;

  constructor(params: {
    message: string;
    status: number;
    code?: UploadErrorCode;
    filename?: string;
    suggestedFilename?: string;
  }) {
    super(params.message);
    this.name = "UploadFileError";
    this.status = params.status;
    this.code = params.code;
    this.filename = params.filename;
    this.suggestedFilename = params.suggestedFilename;
  }
}

export async function uploadSessionFile(
  sessionId: string,
  file: File,
  workspaceDirOrOptions?: string | UploadSessionFileOptions,
  signalArg?: AbortSignal
): Promise<UploadSessionFileResponse> {
  const options: UploadSessionFileOptions =
    typeof workspaceDirOrOptions === "string" || workspaceDirOrOptions === undefined
      ? { workspaceDir: workspaceDirOrOptions, signal: signalArg }
      : { ...workspaceDirOrOptions, signal: workspaceDirOrOptions.signal ?? signalArg };

  const qs = new URLSearchParams({ filename: file.name });
  if (options.workspaceDir) qs.set("workspaceDir", options.workspaceDir);
  if (options.conflict) qs.set("conflict", options.conflict);

  const resp = await fetch(
    `${BACKEND_URL}/api/sessions/${encodeURIComponent(sessionId)}/upload?${qs.toString()}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: await file.arrayBuffer(),
      signal: options.signal,
    }
  );
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    let parsed: {
      error?: unknown;
      code?: unknown;
      filename?: unknown;
      suggestedFilename?: unknown;
    } | null = null;
    try {
      parsed = JSON.parse(errText) as {
        error?: unknown;
        code?: unknown;
        filename?: unknown;
        suggestedFilename?: unknown;
      };
    } catch {
      parsed = null;
    }

    const message =
      (parsed && typeof parsed.error === "string" && parsed.error) ||
      errText ||
      `上传文件失败 (${resp.status})`;
    const code =
      parsed && typeof parsed.code === "string" ? parsed.code : undefined;
    const filename =
      parsed && typeof parsed.filename === "string"
        ? parsed.filename
        : file.name;
    const suggestedFilename =
      parsed && typeof parsed.suggestedFilename === "string"
        ? parsed.suggestedFilename
        : undefined;

    throw new UploadFileError({
      message,
      status: resp.status,
      code,
      filename,
      suggestedFilename,
    });
  }
  return (await resp.json()) as UploadSessionFileResponse;
}

export async function fetchSessionState(
  sessionId: string,
  workspaceDir?: string,
  history = false
): Promise<{
  workspaceDir: string;
  messages?: ChatMessage[];
  plan: PlanDocument | null;
  planMarkdown: string | null;
  hasDefaultReport?: boolean;
  artifacts: ArtifactRecord[];
  experiments: ExperimentEntry[];
  metrics: RunMetricsSnapshot | null;
}> {
  const query = new URLSearchParams();
  if (workspaceDir) query.set("workspaceDir", workspaceDir);
  if (history) query.set("history", "1");
  const qs = "?" + query;
  const resp = await fetch(
    `${BACKEND_URL}/api/sessions/${encodeURIComponent(sessionId)}/state${qs}`,
    { cache: "no-store" }
  );
  if (!resp.ok) {
    throw new Error(`获取会话状态失败 (${resp.status})`);
  }
  return resp.json();
}

export function getSessionFileUrl(
  sessionId: string,
  relativePath: string,
  workspaceDir?: string
): string {
  const cleanRel = relativePath.replace(/^\.?\//, "").replace(/^\.\.\//, "");
  const encodedPath = cleanRel
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const qs = workspaceDir
    ? `?workspaceDir=${encodeURIComponent(workspaceDir)}`
    : "";
  return `${BACKEND_URL}/api/sessions/${encodeURIComponent(sessionId)}/files/${encodedPath}${qs}`;
}

export async function fetchSessionTextFile(
  sessionId: string,
  relativePath: string,
  workspaceDir?: string
): Promise<string | null> {
  try {
    const resp = await fetch(
      getSessionFileUrl(sessionId, relativePath, workspaceDir),
      { cache: "no-store" }
    );
    if (!resp.ok) return null;
    return await resp.text();
  } catch {
    return null;
  }
}

export async function deleteBackendSession(sessionId: string): Promise<void> {
  const response = await fetch(`${BACKEND_URL}/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
  if (!response.ok) throw new Error(`删除会话失败 (${response.status})`);
}

export type PiLabSseEvent =
  | {
      type: "session_ready";
      sessionId: string;
      activeTools: string[];
      activeSkills: string[];
      mode: string;
    }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "tool_start"; toolCallId: string; toolName: string; args: unknown }
  | {
      type: "tool_end";
      toolCallId: string;
      toolName: string;
      isError: boolean;
      text: string;
      details?: unknown;
    }
  | { type: "plan_update"; plan: PlanDocument }
  | {
      type: "artifact_registered";
      artifact: ArtifactRecord;
      artifacts: ArtifactRecord[];
    }
  | { type: "metrics"; metrics: RunMetricsSnapshot }
  | { type: "done"; finalText: string; metrics: RunMetricsSnapshot }
  | { type: "error"; message: string };

/**
 * Consumes PiLab backend's POST /api/sessions/:id/chat SSE stream using native fetch streams.
 */
export async function streamSessionChat(
  params: {
    sessionId: string;
    prompt: string;
    workspaceDir?: string;
    provider?: string;
    model?: string;
    enableCustomTools?: boolean;
    enableSkills?: boolean;
    signal?: AbortSignal;
  },
  onEvent: (event: PiLabSseEvent) => void
): Promise<void> {
  const resp = await fetch(
    `${BACKEND_URL}/api/sessions/${encodeURIComponent(params.sessionId)}/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: params.prompt,
        ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
        ...(params.provider ? { provider: params.provider } : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.enableCustomTools !== undefined
          ? { enableCustomTools: params.enableCustomTools }
          : {}),
        ...(params.enableSkills !== undefined
          ? { enableSkills: params.enableSkills }
          : {}),
      }),
      signal: params.signal,
    }
  );

  if (!resp.ok || !resp.body) {
    throw new Error(`SSE 对话请求失败 (${resp.status}): ${await resp.text()}`);
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";

    for (const block of blocks) {
      const dataLines = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim());
      if (dataLines.length === 0) continue;
      try {
        const parsed = JSON.parse(dataLines.join("\n")) as PiLabSseEvent;
        onEvent(parsed);
      } catch {
        // Ignore partial / heartbeat chunks
      }
    }
  }
}
