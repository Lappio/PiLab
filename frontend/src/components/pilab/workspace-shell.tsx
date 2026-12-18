"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import {
  createBackendSession,
  capabilities,
  listSavedSessions,
  deleteBackendSession,
  fetchBackendHealth,
  fetchProvidersState,
  fetchSessionState,
  fetchSessionTextFile,
  pickLocalDirectory,
  saveProviderConfig,
  streamSessionChat,
  uploadSessionFile,
  type UploadConflictPolicy,
} from "@/lib/api";
import {
  buildSendMessagePayload,
  createPendingAttachments,
  EMPTY_FILE_ERROR_MESSAGE,
  getDisplayAttachmentName,
  hasBlockingPendingAttachments,
  isAttachmentUploadedForSession,
  isEmptyFileAttachment,
  uploadPendingAttachmentsForSend,
  uploadSinglePendingAttachment,
  type PendingAttachment,
} from "@/lib/pending-uploads";
import type {
  ArtifactRecord,
  BackendHealth,
  ChatMessage,
  GeneratedFileKind,
  GeneratedFileRecord,
  Profile,
  ProvidersStateResponse,
  SessionRecord,
} from "@/lib/types";
import { ChatPane } from "./chat-pane";
import { InspectorPane, type InspectorTab } from "./inspector-pane";
import { SessionSidebar } from "./session-sidebar";
import { SettingsDialog } from "./settings-dialog";

function basenameFromPath(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned || "临时会话";
}

function nowTimeStr(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function normalizeRelativePath(rawPath: string, workspaceDir?: string): string {
  let cleaned = rawPath.trim().replace(/\\/g, "/");
  if (workspaceDir) {
    const normWs = workspaceDir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (normWs && cleaned.startsWith(`${normWs}/`)) {
      cleaned = cleaned.slice(normWs.length + 1);
    }
  }
  cleaned = cleaned.replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
  return cleaned;
}

function fileNameFromPath(filePath: string): string {
  const parts = filePath.split("/");
  return parts[parts.length - 1] || filePath;
}

function inferGeneratedFileKind(
  filePath: string,
  explicitKind?: ArtifactRecord["kind"] | string
): GeneratedFileKind {
  if (explicitKind === "report") return "report";
  if (explicitKind === "figure") return "figure";
  if (explicitKind === "data") return "data";

  const lower = filePath.toLowerCase();
  if (/\.(md|markdown)$/.test(lower)) return "report";
  if (/\.(png|jpe?g|gif|svg|webp)$/.test(lower)) return "figure";
  if (/\.(csv|tsv|xlsx|xls|parquet|json|jsonl|pkl|joblib)$/.test(lower)) return "data";
  if (/\.(py|ts|tsx|js|jsx|sh|sql|r|ipynb|ya?ml|toml|html)$/.test(lower)) return "code";
  return "file";
}

function artifactToGeneratedFile(art: ArtifactRecord): GeneratedFileRecord {
  const normalizedPath = normalizeRelativePath(art.path);
  const name = fileNameFromPath(normalizedPath);
  return {
    path: normalizedPath,
    name,
    kind: inferGeneratedFileKind(normalizedPath, art.kind),
    title: art.title || name,
    description: art.description || undefined,
    sizeBytes: art.size_bytes,
    createdAt: art.created_at,
    previewUrl: art.previewUrl,
  };
}

function mergeGeneratedFiles(
  existing: GeneratedFileRecord[],
  incoming: GeneratedFileRecord[]
): GeneratedFileRecord[] {
  if (incoming.length === 0) return existing;
  const byPath = new Map<string, GeneratedFileRecord>();
  const order: string[] = [];

  for (const item of existing) {
    const key = normalizeRelativePath(item.path);
    if (!key) continue;
    byPath.set(key, { ...item, path: key, name: item.name || fileNameFromPath(key) });
    order.push(key);
  }

  for (const item of incoming) {
    const key = normalizeRelativePath(item.path);
    if (!key) continue;
    const prev = byPath.get(key);
    if (!prev) {
      byPath.set(key, { ...item, path: key, name: item.name || fileNameFromPath(key) });
      order.push(key);
    } else {
      byPath.set(key, {
        ...prev,
        ...item,
        path: key,
        name: item.name || prev.name || fileNameFromPath(key),
        kind: item.kind !== "file" ? item.kind : prev.kind,
        title: item.title || prev.title,
        description: item.description || prev.description,
        sizeBytes: item.sizeBytes ?? prev.sizeBytes,
        createdAt: item.createdAt || prev.createdAt,
        previewUrl: item.previewUrl || prev.previewUrl,
      });
    }
  }

  return order.map((key) => byPath.get(key)!);
}

function isSafeAgentFilePath(relPath: string): boolean {
  if (!relPath || relPath.includes("..")) return false;
  if (relPath.startsWith(".pilab/") || relPath === "plan.json" || relPath === "plan.md") {
    return false;
  }
  return true;
}

function extractGeneratedFilesFromToolCall(
  toolName: string,
  args: Record<string, unknown> | undefined,
  details: unknown,
  workspaceDir?: string
): GeneratedFileRecord[] {
  const results: GeneratedFileRecord[] = [];
  const pushPath = (
    rawPath: unknown,
    meta?: { title?: string; description?: string; kind?: string; sizeBytes?: number; createdAt?: string; previewUrl?: string }
  ) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const normalized = normalizeRelativePath(rawPath, workspaceDir);
    if (!isSafeAgentFilePath(normalized)) return;
    const name = fileNameFromPath(normalized);
    results.push({
      path: normalized,
      name,
      kind: inferGeneratedFileKind(normalized, meta?.kind),
      title: meta?.title || name,
      description: meta?.description,
      sizeBytes: meta?.sizeBytes,
      createdAt: meta?.createdAt,
      previewUrl: meta?.previewUrl,
    });
  };

  if (toolName === "write") {
    pushPath(args?.path ?? args?.file_path ?? args?.filePath);
  } else if (toolName === "register_artifact") {
    const detailsObj =
      details && typeof details === "object"
        ? (details as Record<string, unknown>)
        : undefined;
    const artifactDetail =
      detailsObj?.artifact && typeof detailsObj.artifact === "object"
        ? (detailsObj.artifact as Partial<ArtifactRecord>)
        : undefined;
    pushPath(artifactDetail?.path ?? args?.path, {
      title:
        typeof artifactDetail?.title === "string"
          ? artifactDetail.title
          : typeof args?.title === "string"
            ? args.title
            : undefined,
      description:
        typeof artifactDetail?.description === "string"
          ? artifactDetail.description
          : typeof args?.description === "string"
            ? args.description
            : undefined,
      kind:
        typeof artifactDetail?.kind === "string"
          ? artifactDetail.kind
          : typeof args?.kind === "string"
            ? args.kind
            : undefined,
      sizeBytes:
        typeof artifactDetail?.size_bytes === "number"
          ? artifactDetail.size_bytes
          : undefined,
      createdAt:
        typeof artifactDetail?.created_at === "string"
          ? artifactDetail.created_at
          : undefined,
      previewUrl:
        typeof artifactDetail?.previewUrl === "string"
          ? artifactDetail.previewUrl
          : undefined,
    });
  } else if (toolName === "execute_python" && details && typeof details === "object") {
    const detailsObj = details as Record<string, unknown>;
    const candidateLists = [
      detailsObj.artifacts,
      detailsObj.files,
      detailsObj.generated_files,
      detailsObj.saved_files,
    ];
    for (const list of candidateLists) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (typeof item === "string") {
          pushPath(item);
        } else if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          pushPath(rec.path, {
            title: typeof rec.title === "string" ? rec.title : undefined,
            description: typeof rec.description === "string" ? rec.description : undefined,
            kind: typeof rec.kind === "string" ? rec.kind : undefined,
            sizeBytes:
              typeof rec.size_bytes === "number"
                ? rec.size_bytes
                : typeof rec.sizeBytes === "number"
                  ? rec.sizeBytes
                  : undefined,
          });
        }
      }
    }
  }

  return mergeGeneratedFiles([], results);
}

function hydrateRestoredMessagesWithFiles(
  messages: ChatMessage[],
  sessionFiles: GeneratedFileRecord[],
  workspaceDir?: string
): ChatMessage[] {
  if (messages.length === 0) return messages;

  const attachedPaths = new Set<string>();
  const hydrated = messages.map((msg) => {
    if (msg.role !== "assistant") return msg;
    let msgFiles = msg.generatedFiles ? [...msg.generatedFiles] : [];
    for (const tc of msg.toolCalls ?? []) {
      if (tc.state === "output-error") continue;
      const fromTool = extractGeneratedFilesFromToolCall(
        tc.name,
        tc.args,
        tc.details,
        workspaceDir
      );
      if (fromTool.length > 0) {
        msgFiles = mergeGeneratedFiles(msgFiles, fromTool);
      }
    }
    for (const f of msgFiles) attachedPaths.add(f.path);
    return msgFiles.length > 0 ? { ...msg, generatedFiles: msgFiles } : msg;
  });

  if (sessionFiles.length === 0) return hydrated;

  const unattached = sessionFiles.filter((f) => !attachedPaths.has(f.path));
  if (unattached.length === 0) return hydrated;

  // Map unattached session files to assistant messages that mention them, or fall back to the last assistant message.
  const lastAssistantIdx = [...hydrated]
    .map((m, idx) => ({ m, idx }))
    .filter(({ m }) => m.role === "assistant")
    .pop()?.idx;

  if (lastAssistantIdx === undefined) return hydrated;

  const extraByIdx = new Map<number, GeneratedFileRecord[]>();
  for (const file of unattached) {
    let targetIdx = lastAssistantIdx;
    for (let i = hydrated.length - 1; i >= 0; i--) {
      const m = hydrated[i];
      if (
        m.role === "assistant" &&
        m.content &&
        (m.content.includes(file.path) || m.content.includes(file.name))
      ) {
        targetIdx = i;
        break;
      }
    }
    const existingList = extraByIdx.get(targetIdx) ?? [];
    existingList.push(file);
    extraByIdx.set(targetIdx, existingList);
  }

  return hydrated.map((msg, idx) => {
    const extras = extraByIdx.get(idx);
    if (!extras || extras.length === 0) return msg;
    return {
      ...msg,
      generatedFiles: mergeGeneratedFiles(msg.generatedFiles ?? [], extras),
    };
  });
}

function createEmptySessionPlaceholder(mode: Profile): SessionRecord {
  return {
    id: "",
    title: "新数据科学对话",
    workspaceDir: "未绑定目录（发送消息后自动创建临时工作区）",
    workspaceName: "临时会话",
    mode,
    updatedAt: "",
    messages: [],
    plan: null,
    artifacts: [],
    experiments: [],
    metrics: null,
    reportMarkdown: null,
    agentFiles: [],
  };
}

export function PiLabWorkspace() {
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [defaultMode, setDefaultMode] = useState<Profile>("full");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("report");
  const [selectedFile, setSelectedFile] = useState<GeneratedFileRecord | null>(null);
  const [pickingProject, setPickingProject] = useState(false);
  const [newChatCounter, setNewChatCounter] = useState(0);
  const [health, setHealth] = useState<BackendHealth | null>(null);
  const [providersState, setProvidersState] =
    useState<ProvidersStateResponse | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);

  const [draft, setDraft] = useState("");
  const [pendingFiles, setPendingFiles] = useState<PendingAttachment[]>([]);
  const pendingFilesRef = useRef<PendingAttachment[]>(pendingFiles);
  const uploadControllersRef = useRef(new Map<string, AbortController>());
  const sendUploadControllerRef = useRef<{
    sessionId: string;
    controller: AbortController;
    fileIds: Set<string>;
  } | null>(null);
  const streams = useRef(new Map<string, AbortController>());
  const creatingSessionRef = useRef(false);
  const pickingProjectRef = useRef(false);
  const sessionsRef = useRef<SessionRecord[]>(sessions);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);

  useEffect(() => {
    pendingFilesRef.current = pendingFiles;
  }, [pendingFiles]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  // Open local workspace folder dialog & Settings dialog
  const [folderDialogOpen, setFolderDialogOpen] = useState(false);
  const [folderInput, setFolderInput] = useState("");
  const [folderError, setFolderError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const activeSession =
    sessions.find((s) => s.id === activeSessionId) ?? null;
  const inspectorSession = useMemo(
    () => activeSession ?? createEmptySessionPlaceholder(defaultMode),
    [activeSession, defaultMode]
  );

  // Sync dark/light class onto <html>
  useEffect(() => {
    const saved = window.localStorage.getItem("pilab-theme");
    if (saved === "light" || saved === "dark") {
      setTheme(saved);
      document.documentElement.classList.toggle("dark", saved === "dark");
    } else {
      document.documentElement.classList.add("dark");
    }
  }, []);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      document.documentElement.classList.toggle("dark", next === "dark");
      window.localStorage.setItem("pilab-theme", next);
      return next;
    });
  }, []);

  // Poll backend health lightly
  useEffect(() => {
    let mounted = true;
    const poll = async () => {
      const h = await fetchBackendHealth();
      if (mounted) setHealth(h);
    };
    poll();
    const timer = setInterval(poll, 10_000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, []);

  const online = health?.status === "ok";
  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    listSavedSessions().then(records => {
      if (cancelled) return;
      setSessions(prev => [
        ...records.filter(item => !prev.some(s => s.id === item.sessionId)).map(item => ({
          id: item.sessionId, title: item.title || "新数据科学对话",
          workspaceDir: item.workspaceDir, workspaceName: basenameFromPath(item.workspaceDir) === item.sessionId ? "临时会话" : basenameFromPath(item.workspaceDir),
          mode: item.mode, updatedAt: new Date(item.updatedAt).toLocaleTimeString("zh-CN", {
            hour: "2-digit", minute: "2-digit",
          }),
          messages: [], plan: null, artifacts: [], experiments: [], metrics: null,
          reportMarkdown: null, agentFiles: [],
        })),
        ...prev,
      ]);
    }).catch(() => { /* Keep local sessions available while reconnecting. */ });
    return () => { cancelled = true; };
  }, [online]);

  const handleRefreshModels = useCallback(async () => {
    setModelsLoading(true);
    try {
      const [nextProviders, nextHealth] = await Promise.all([
        fetchProvidersState().catch(() => null),
        fetchBackendHealth(),
      ]);
      if (nextProviders) setProvidersState(nextProviders);
      setHealth(nextHealth);
    } finally {
      setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!online) return;
    let cancelled = false;
    setModelsLoading(true);
    fetchProvidersState()
      .then((resp) => {
        if (!cancelled) setProvidersState(resp);
      })
      .catch(() => {
        /* Keep existing provider list while backend reconnects. */
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [online]);

  const selectedProvider =
    providersState != null
      ? providersState.hasConfiguredAuth
        ? providersState.activeProvider
        : null
      : health?.hasConfiguredAuth
        ? health.provider
        : null;
  const selectedModel =
    providersState != null
      ? providersState.hasConfiguredAuth
        ? providersState.activeModel
        : null
      : health?.hasConfiguredAuth
        ? health.model
        : null;
  const selectedModelRef = useRef<{
    provider: string | null;
    model: string | null;
  }>({
    provider: selectedProvider,
    model: selectedModel,
  });
  selectedModelRef.current = {
    provider: selectedProvider,
    model: selectedModel,
  };

  const handleSelectModel = useCallback(
    async (providerId: string, modelId: string) => {
      const updated = await saveProviderConfig({
        providerId,
        modelId,
        setAsDefault: true,
      });
      selectedModelRef.current = {
        provider: updated.hasConfiguredAuth ? updated.activeProvider : null,
        model: updated.hasConfiguredAuth ? updated.activeModel : null,
      };
      setProvidersState(updated);
      const nextHealth = await fetchBackendHealth();
      if (nextHealth) {
        setHealth(nextHealth);
      } else {
        setHealth((prev) =>
          prev
            ? {
                ...prev,
                provider: updated.activeProvider,
                model: updated.activeModel,
                hasConfiguredAuth: updated.hasConfiguredAuth,
              }
            : prev
        );
      }
    },
    []
  );

  const updateSession = useCallback(
    (sessionId: string, updater: (prev: SessionRecord) => SessionRecord) => {
      setSessions((list) =>
        list.map((s) => (s.id === sessionId ? updater(s) : s))
      );
    },
    []
  );

  const refreshSessionWorkspaceState = useCallback(
    async (
      sessionId: string,
      workspaceDir?: string,
      history = false,
      attachNewFilesToMessageId?: string
    ) => {
      try {
        const state = await fetchSessionState(sessionId, workspaceDir, history);

        const reportArtifact = state.artifacts.find((a) => a.kind === "report");
        const reportPath = reportArtifact?.path ?? "reports/analysis_report.md";
        const reportText =
          !reportArtifact && state.hasDefaultReport === false
            ? null
            : await fetchSessionTextFile(
                sessionId,
                reportPath,
                state.workspaceDir
              );

        const artifactFiles = state.artifacts.map(artifactToGeneratedFile);
        const reportFiles: GeneratedFileRecord[] =
          reportText !== null || state.hasDefaultReport
            ? [
                {
                  path: normalizeRelativePath(reportPath),
                  name: fileNameFromPath(normalizeRelativePath(reportPath)),
                  kind: "report",
                  title: reportArtifact?.title || "分析报告",
                  description: reportArtifact?.description,
                  sizeBytes: reportArtifact?.size_bytes,
                  createdAt: reportArtifact?.created_at,
                },
              ]
            : [];

        updateSession(sessionId, (prev) => {
          const effectiveWorkspaceDir = state.workspaceDir || prev.workspaceDir;
          const baseMessages = prev.messages.length
            ? prev.messages
            : (state.messages ?? prev.messages);

          const toolDerivedFiles: GeneratedFileRecord[] = [];
          for (const msg of baseMessages) {
            if (msg.role !== "assistant") continue;
            for (const tc of msg.toolCalls ?? []) {
              if (tc.state === "output-error") continue;
              toolDerivedFiles.push(
                ...extractGeneratedFilesFromToolCall(
                  tc.name,
                  tc.args,
                  tc.details,
                  effectiveWorkspaceDir
                )
              );
            }
          }

          const derivedFiles = mergeGeneratedFiles(
            mergeGeneratedFiles(artifactFiles, reportFiles),
            toolDerivedFiles
          );
          const prevPaths = new Set(prev.agentFiles.map((f) => f.path));
          const mergedAgentFiles = mergeGeneratedFiles(prev.agentFiles, derivedFiles);
          const newlyDiscovered = derivedFiles.filter((f) => !prevPaths.has(f.path));

          let nextMessages = baseMessages;
          if (!prev.messages.length && state.messages?.length) {
            nextMessages = hydrateRestoredMessagesWithFiles(
              state.messages,
              mergedAgentFiles,
              effectiveWorkspaceDir
            );
          } else if (attachNewFilesToMessageId && newlyDiscovered.length > 0) {
            nextMessages = baseMessages.map((m) =>
              m.id === attachNewFilesToMessageId
                ? {
                    ...m,
                    generatedFiles: mergeGeneratedFiles(
                      m.generatedFiles ?? [],
                      newlyDiscovered
                    ),
                  }
                : m
            );
          }

          return {
            ...prev,
            workspaceDir: effectiveWorkspaceDir,
            messages: nextMessages,
            plan: state.plan,
            artifacts: state.artifacts.length > 0 ? state.artifacts : prev.artifacts,
            experiments:
              state.experiments.length > 0 ? state.experiments : prev.experiments,
            metrics: state.metrics ?? prev.metrics,
            reportMarkdown: reportText ?? prev.reportMarkdown,
            agentFiles: mergedAgentFiles,
          };
        });
      } catch {
        // Backend offline or session not yet materialized
      }
    },
    [updateSession]
  );

  const abortAllPendingUploads = useCallback(() => {
    for (const ctrl of uploadControllersRef.current.values()) {
      ctrl.abort();
    }
    uploadControllersRef.current.clear();
    if (sendUploadControllerRef.current) {
      sendUploadControllerRef.current.controller.abort();
      sendUploadControllerRef.current = null;
    }
  }, []);

  const resetPendingUploads = useCallback(() => {
    abortAllPendingUploads();
    pendingFilesRef.current = [];
    setPendingFiles([]);
  }, [abortAllPendingUploads]);

  const createNewSession = useCallback(
    async (explicitWorkspaceDir?: string) => {
      const id = `web_${Date.now()}`;
      const mode = defaultMode;
      let resolvedDir = explicitWorkspaceDir?.trim() || "";

      try {
        const { provider, model } = selectedModelRef.current;
        const created = await createBackendSession({
          sessionId: id,
          ...(resolvedDir ? { workspaceDir: resolvedDir } : {}),
          ...(provider && model ? { provider, model } : {}),
          ...capabilities(mode),
        });
        resolvedDir = created.workspaceDir;
      } catch {
        resolvedDir = resolvedDir || `workspace/${id}`;
      }

      const workspaceName = explicitWorkspaceDir?.trim()
        ? basenameFromPath(resolvedDir)
        : "临时会话";

      const newSession: SessionRecord = {
        id,
        title: explicitWorkspaceDir?.trim()
          ? `${workspaceName} 分析对话`
          : "新数据科学对话",
        workspaceDir: resolvedDir,
        workspaceName,
        mode,
        updatedAt: nowTimeStr(),
        messages: [],
        plan: null,
        artifacts: [],
        experiments: [],
        metrics: null,
        reportMarkdown: null,
        agentFiles: [],
      };

      resetPendingUploads();
      setSessions((prev) => {
        const next = [newSession, ...prev];
        sessionsRef.current = next;
        return next;
      });
      activeSessionIdRef.current = id;
      setActiveSessionId(id);
      setSelectedFile(null);
      setInspectorOpen(false);
    },
    [defaultMode, resetPendingUploads]
  );

  const updatePendingAttachment = useCallback(
    (id: string, updater: (prev: PendingAttachment) => PendingAttachment) => {
      setPendingFiles((prev) => {
        const next = prev.map((item) => (item.id === id ? updater(item) : item));
        pendingFilesRef.current = next;
        return next;
      });
    },
    []
  );

  const handleAddFiles = useCallback((files: File[]) => {
    if (files.length === 0) return;
    const additions = createPendingAttachments(files);
    setPendingFiles((prev) => {
      const next = [...prev, ...additions];
      pendingFilesRef.current = next;
      return next;
    });
  }, []);

  const handleRemovePendingFile = useCallback((id: string) => {
    uploadControllersRef.current.get(id)?.abort();
    uploadControllersRef.current.delete(id);
    if (sendUploadControllerRef.current?.fileIds.has(id)) {
      sendUploadControllerRef.current.controller.abort();
      sendUploadControllerRef.current = null;
    }
    setPendingFiles((prev) => {
      const next = prev.filter((item) => item.id !== id);
      pendingFilesRef.current = next;
      return next;
    });
  }, []);

  const ensureTargetSession = useCallback(
    async (titleHint?: string): Promise<SessionRecord | null> => {
      const existing =
        sessionsRef.current.find((s) => s.id === activeSessionIdRef.current) ??
        null;
      if (existing) {
        return existing;
      }
      if (creatingSessionRef.current) {
        return null;
      }

      creatingSessionRef.current = true;
      try {
        const id = `web_${Date.now()}`;
        let resolvedDir = `workspace/${id}`;
        try {
          const { provider, model } = selectedModelRef.current;
          const created = await createBackendSession({
            sessionId: id,
            ...(provider && model ? { provider, model } : {}),
            ...capabilities(defaultMode),
          });
          resolvedDir = created.workspaceDir;
        } catch {
          // Fallback when backend isn't started yet
        }
        const createdSession: SessionRecord = {
          id,
          title: titleHint?.trim().slice(0, 18) || "新分析任务",
          workspaceDir: resolvedDir,
          workspaceName: "临时会话",
          mode: defaultMode,
          updatedAt: nowTimeStr(),
          messages: [],
          plan: null,
          artifacts: [],
          experiments: [],
          metrics: null,
          reportMarkdown: null,
          agentFiles: [],
        };
        setSessions((prev) => {
          const next = [createdSession, ...prev];
          sessionsRef.current = next;
          return next;
        });
        activeSessionIdRef.current = id;
        setActiveSessionId(id);
        return createdSession;
      } finally {
        creatingSessionRef.current = false;
      }
    },
    [defaultMode]
  );

  const handleNewChat = useCallback(() => {
    resetPendingUploads();
    setActiveSessionId(null);
    activeSessionIdRef.current = null;
    setSelectedFile(null);
    setDraft("");
    setInspectorOpen(false);
    setNewChatCounter((c) => c + 1);
  }, [resetPendingUploads]);

  const handleNewProject = useCallback(async () => {
    if (pickingProjectRef.current) return;
    pickingProjectRef.current = true;
    setPickingProject(true);
    setFolderError(null);
    try {
      const res = await pickLocalDirectory("选择工作目录");
      if (!res.cancelled && res.path) {
        await createNewSession(res.path);
      } else if (!res.cancelled) {
        setFolderError(
          res.error || "未能打开系统文件夹选择器，请手动输入目录路径。"
        );
        setFolderDialogOpen(true);
      }
    } catch (err) {
      setFolderError(
        err instanceof Error && err.message
          ? err.message
          : "未能打开系统文件夹选择器，请手动输入目录路径。"
      );
      setFolderDialogOpen(true);
    } finally {
      pickingProjectRef.current = false;
      setPickingProject(false);
    }
  }, [createNewSession]);

  const handleOpenGeneratedFile = useCallback((file: GeneratedFileRecord) => {
    setSelectedFile(file);
    setInspectorTab("files");
    setInspectorOpen(true);
  }, []);

  const handleClearSelectedFile = useCallback(() => {
    setSelectedFile(null);
  }, []);

  const handleInspectorTabChange = useCallback((tab: InspectorTab) => {
    setInspectorTab(tab);
    if (tab !== "files") {
      setSelectedFile(null);
    }
  }, []);

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      updateSession(sessionId, (prev) => ({ ...prev, deletion: "pending" }));
      streams.current.get(sessionId)?.abort();
      try {
        await deleteBackendSession(sessionId);
      } catch {
        updateSession(sessionId, (prev) => ({ ...prev, deletion: "failed" }));
        return;
      }
      const remaining = sessionsRef.current.filter((s) => s.id !== sessionId);
      const nextActive =
        remaining.find((s) => s.deletion !== "pending")?.id ?? null;
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      if (activeSessionIdRef.current === sessionId) {
        resetPendingUploads();
        setActiveSessionId(nextActive);
        activeSessionIdRef.current = nextActive;
        setSelectedFile(null);
        setInspectorOpen(false);
      }
    },
    [resetPendingUploads, updateSession]
  );

  const retryPendingFile = useCallback(
    async (id: string, conflictOverride?: UploadConflictPolicy) => {
      const current = pendingFilesRef.current.find((item) => item.id === id);
      if (!current || current.status === "uploading") return;

      if (isEmptyFileAttachment(current)) {
        updatePendingAttachment(id, (prev) => ({
          ...prev,
          status: "error",
          errorCode: "EMPTY_FILE",
          errorMessage: EMPTY_FILE_ERROR_MESSAGE,
          suggestedFilename: undefined,
        }));
        return;
      }

      const existingSession =
        sessionsRef.current.find((s) => s.id === activeSessionIdRef.current) ??
        null;
      if (
        existingSession &&
        (existingSession.deletion === "pending" ||
          streams.current.has(existingSession.id))
      ) {
        return;
      }

      const targetSession = await ensureTargetSession(draft);
      if (!targetSession) return;

      const controller = new AbortController();
      uploadControllersRef.current.set(id, controller);
      const effectiveWorkspaceDir = targetSession.workspaceDir.startsWith(
        "workspace/"
      )
        ? undefined
        : targetSession.workspaceDir;
      try {
        const res = await uploadSinglePendingAttachment({
          item: current,
          sessionId: targetSession.id,
          workspaceDir: effectiveWorkspaceDir,
          conflict: conflictOverride,
          signal: controller.signal,
          uploader: uploadSessionFile,
          onUpdate: updatePendingAttachment,
        });
        if (res.ok && !controller.signal.aborted) {
          void refreshSessionWorkspaceState(
            targetSession.id,
            effectiveWorkspaceDir
          );
        }
      } finally {
        if (uploadControllersRef.current.get(id) === controller) {
          uploadControllersRef.current.delete(id);
        }
      }
    },
    [
      draft,
      ensureTargetSession,
      refreshSessionWorkspaceState,
      updatePendingAttachment,
    ]
  );

  const handleSend = useCallback(async () => {
    const filesSnapshot = [...pendingFilesRef.current];
    if (
      creatingSessionRef.current ||
      filesSnapshot.some((item) => item.status === "uploading") ||
      (activeSession &&
        (activeSession.deletion === "pending" ||
          streams.current.has(activeSession.id)))
    ) {
      return;
    }
    const trimmed = draft.trim();
    if (!trimmed && filesSnapshot.length === 0) return;

    // Never send while unresolved duplicate conflicts or 0-byte empty files exist.
    if (hasBlockingPendingAttachments(filesSnapshot)) {
      return;
    }

    // If no session exists yet, spin up a live session seamlessly and keep it active
    // so any subsequent per-file retry uploads into the exact same session workspace.
    const targetSession = await ensureTargetSession(trimmed);
    if (!targetSession) return;

    const sid = targetSession.id;
    const controller = new AbortController();
    streams.current.set(sid, controller);

    const effectiveWorkspaceDir = targetSession.workspaceDir.startsWith(
      "workspace/"
    )
      ? undefined
      : targetSession.workspaceDir;

    // 1. Upload attached CSV/Excel files first without clearing draft or pendingFiles.
    let uploadedNames: string[] = [];
    let uploadedIds: string[] = [];
    if (filesSnapshot.length > 0) {
      const snapshotIds = new Set(filesSnapshot.map((item) => item.id));
      sendUploadControllerRef.current = {
        sessionId: sid,
        controller,
        fileIds: snapshotIds,
      };
      let uploadResult;
      try {
        uploadResult = await uploadPendingAttachmentsForSend({
          items: filesSnapshot,
          sessionId: sid,
          workspaceDir: effectiveWorkspaceDir,
          signal: controller.signal,
          uploader: uploadSessionFile,
          onUpdate: updatePendingAttachment,
        });
      } finally {
        if (sendUploadControllerRef.current?.controller === controller) {
          sendUploadControllerRef.current = null;
        }
      }

      if (
        !uploadResult.ok ||
        uploadResult.aborted ||
        controller.signal.aborted ||
        activeSessionIdRef.current !== sid
      ) {
        if (streams.current.get(sid) === controller) streams.current.delete(sid);
        return;
      }

      // Re-verify against current pending list in case user removed or added attachments mid-upload.
      const latestPending = pendingFilesRef.current;
      const latestIds = new Set(latestPending.map((item) => item.id));
      const snapshotIntact = filesSnapshot.every((item) =>
        latestIds.has(item.id)
      );
      if (
        !snapshotIntact ||
        latestPending.length === 0 ||
        latestPending.some(
          (item) => !isAttachmentUploadedForSession(item, sid)
        )
      ) {
        if (streams.current.get(sid) === controller) streams.current.delete(sid);
        return;
      }

      uploadedNames = latestPending.map(getDisplayAttachmentName);
      uploadedIds = latestPending.map((item) => item.id);

      if (!trimmed && uploadedNames.length === 0) {
        if (streams.current.get(sid) === controller) streams.current.delete(sid);
        return;
      }
    } else if (activeSessionIdRef.current !== sid) {
      if (streams.current.get(sid) === controller) streams.current.delete(sid);
      return;
    }

    // Only clear draft and uploaded attachments after all uploads have succeeded.
    setDraft("");
    if (uploadedIds.length > 0) {
      const uploadedIdSet = new Set(uploadedIds);
      setPendingFiles((prev) => {
        const next = prev.filter((item) => !uploadedIdSet.has(item.id));
        pendingFilesRef.current = next;
        return next;
      });
    }

    const { finalPrompt, userContent, attachments } = buildSendMessagePayload(
      trimmed,
      uploadedNames
    );

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: "user",
      content: userContent,
      attachments,
      createdAt: nowTimeStr(),
    };

    const asstId = `a_${Date.now() + 1}`;
    const asstMsg: ChatMessage = {
      id: asstId,
      role: "assistant",
      content: "",
      reasoning: "",
      isReasoningStreaming: false,
      toolCalls: [],
      createdAt: nowTimeStr(),
      isStreaming: true,
    };

    updateSession(sid, (prev) => ({
      ...prev,
      title:
        prev.messages.length === 0 && trimmed
          ? trimmed.slice(0, 22)
          : prev.title,
      updatedAt: nowTimeStr(),
      messages: [...prev.messages, userMsg, asstMsg],
    }));

    const reasoningStartRef = { ts: 0 };

    try {
      const { provider, model } = selectedModelRef.current;
      await streamSessionChat(
        {
          sessionId: sid,
          prompt: finalPrompt,
          workspaceDir: targetSession.workspaceDir.startsWith("workspace/")
            ? undefined
            : targetSession.workspaceDir,
          ...(provider && model ? { provider, model } : {}),
          ...capabilities(targetSession.mode),
          signal: controller.signal,
        },
        (ev) => {
          if (ev.type === "thinking_delta") {
            if (!reasoningStartRef.ts) reasoningStartRef.ts = Date.now();
            updateSession(sid, (prev) => ({
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === asstId
                  ? {
                      ...m,
                      reasoning: (m.reasoning ?? "") + ev.delta,
                      isReasoningStreaming: true,
                    }
                  : m
              ),
            }));
          } else if (ev.type === "text_delta") {
            const elapsedSec = reasoningStartRef.ts
              ? Math.max(1, Math.round((Date.now() - reasoningStartRef.ts) / 1000))
              : undefined;
            updateSession(sid, (prev) => ({
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === asstId
                  ? {
                      ...m,
                      content: m.content + ev.delta,
                      isReasoningStreaming: false,
                      ...(elapsedSec && !m.reasoningDurationSec
                        ? { reasoningDurationSec: elapsedSec }
                        : {}),
                    }
                  : m
              ),
            }));
          } else if (ev.type === "tool_start") {
            updateSession(sid, (prev) => ({
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === asstId
                  ? {
                      ...m,
                      isReasoningStreaming: false,
                      toolCalls: [
                        ...(m.toolCalls ?? []),
                        {
                          id: ev.toolCallId,
                          name: ev.toolName,
                          args: (ev.args as Record<string, unknown>) ?? {},
                          state: "input-available",
                        },
                      ],
                    }
                  : m
              ),
            }));
          } else if (ev.type === "tool_end") {
            updateSession(sid, (prev) => {
              let extracted: GeneratedFileRecord[] = [];
              const nextMessages: ChatMessage[] = prev.messages.map((m) => {
                if (m.id !== asstId) return m;
                const matchedTc = (m.toolCalls ?? []).find(
                  (tc) => tc.id === ev.toolCallId
                );
                if (!ev.isError) {
                  extracted = extractGeneratedFilesFromToolCall(
                    ev.toolName,
                    matchedTc?.args,
                    ev.details,
                    prev.workspaceDir
                  );
                }
                return {
                  ...m,
                  toolCalls: (m.toolCalls ?? []).map((tc) =>
                    tc.id === ev.toolCallId
                      ? {
                          ...tc,
                          state: ev.isError
                            ? ("output-error" as const)
                            : ("output-available" as const),
                          outputText: ev.isError ? undefined : ev.text,
                          errorText: ev.isError ? ev.text : undefined,
                          details: ev.details,
                        }
                      : tc
                  ),
                  ...(extracted.length > 0
                    ? {
                        generatedFiles: mergeGeneratedFiles(
                          m.generatedFiles ?? [],
                          extracted
                        ),
                      }
                    : {}),
                };
              });
              return {
                ...prev,
                messages: nextMessages,
                agentFiles:
                  extracted.length > 0
                    ? mergeGeneratedFiles(prev.agentFiles, extracted)
                    : prev.agentFiles,
              };
            });
          } else if (ev.type === "plan_update") {
            updateSession(sid, (prev) => ({ ...prev, plan: ev.plan }));
          } else if (ev.type === "artifact_registered") {
            updateSession(sid, (prev) => {
              const prevArtifactPaths = new Set(
                prev.artifacts.map((a) => normalizeRelativePath(a.path))
              );
              const allGenerated = ev.artifacts.map(artifactToGeneratedFile);
              const singleGenerated = artifactToGeneratedFile(ev.artifact);
              const diffGenerated = allGenerated.filter(
                (f) => !prevArtifactPaths.has(f.path)
              );
              const turnGenerated = mergeGeneratedFiles(
                [singleGenerated],
                diffGenerated
              );

              return {
                ...prev,
                artifacts: ev.artifacts,
                agentFiles: mergeGeneratedFiles(prev.agentFiles, allGenerated),
                messages: prev.messages.map((m) =>
                  m.id === asstId
                    ? {
                        ...m,
                        generatedFiles: mergeGeneratedFiles(
                          m.generatedFiles ?? [],
                          turnGenerated
                        ),
                      }
                    : m
                ),
              };
            });
          } else if (ev.type === "metrics" || ev.type === "done") {
            updateSession(sid, (prev) => ({
              ...prev,
              metrics: ev.metrics,
              messages: prev.messages.map((m) =>
                m.id === asstId
                  ? {
                      ...m,
                      isStreaming: false,
                      isReasoningStreaming: false,
                      content:
                        ev.type === "done" && !m.content && ev.finalText
                          ? ev.finalText
                          : m.content,
                    }
                  : m
              ),
            }));
          } else if (ev.type === "error") {
            updateSession(sid, (prev) => ({
              ...prev,
              messages: prev.messages.map((m) =>
                m.id === asstId
                  ? {
                      ...m,
                      isStreaming: false,
                      isReasoningStreaming: false,
                      content:
                        (m.content ? `${m.content}\n\n` : "") +
                        `> **运行出错**：${ev.message}`,
                    }
                  : m
              ),
            }));
          }
        }
      );

      if (controller.signal.aborted) return;
      void refreshSessionWorkspaceState(
        sid,
        targetSession.workspaceDir.startsWith("workspace/")
          ? undefined
          : targetSession.workspaceDir,
        false,
        asstId
      );
    } catch (err) {
      const isAbort = controller.signal.aborted;
      updateSession(sid, (prev) => ({
        ...prev,
        messages: prev.messages.map((m) =>
          m.id === asstId
            ? {
                ...m,
                isStreaming: false,
                isReasoningStreaming: false,
                content: isAbort
                  ? `${m.content}\n\n_(已手动停止生成)_`
                  : `无法连接 PiLab 后端服务（\`http://127.0.0.1:3001\`）。\n\n请先运行 \`npm --prefix backend run dev\` 启动后端 SSE 服务（Python 计算底座会在首次执行代码时自动懒加载）。\n\n> 错误详情：${err instanceof Error ? err.message : String(err)}`,
              }
            : m
        ),
      }));
    } finally {
      if (streams.current.get(sid) === controller) streams.current.delete(sid);
    }
  }, [
    activeSession,
    draft,
    ensureTargetSession,
    refreshSessionWorkspaceState,
    updatePendingAttachment,
    updateSession,
  ]);

  const handleStop = useCallback(() => {
    abortAllPendingUploads();
    if (activeSession) {
      streams.current.get(activeSession.id)?.abort();
    }
  }, [abortAllPendingUploads, activeSession]);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      {/* Column 1: Left Sessions & Projects Sidebar */}
      {!sidebarCollapsed && (
        <SessionSidebar
          sessions={sessions}
          activeSessionId={activeSession?.id ?? null}
          theme={theme}
          defaultMode={defaultMode}
          health={health}
          onSelectSession={(id) => {
            if (id !== activeSessionIdRef.current) {
              resetPendingUploads();
            }
            activeSessionIdRef.current = id;
            setActiveSessionId(id);
            setSelectedFile(null);
            setInspectorOpen(false);
            const found = sessions.find((s) => s.id === id);
            if (found) {
              refreshSessionWorkspaceState(
                found.id,
                found.workspaceDir.startsWith("workspace/")
                  ? undefined
                  : found.workspaceDir,
                !found.messages.length
              );
            }
          }}
          onNewTempSession={handleNewChat}
          onNewProject={handleNewProject}
          pickingProject={pickingProject}
          onDeleteSession={handleDeleteSession}
          onToggleTheme={handleToggleTheme}
          onToggleDefaultMode={setDefaultMode}
          onCollapse={() => setSidebarCollapsed(true)}
          onJumpToMetrics={() => {
            setSelectedFile(null);
            setInspectorOpen(true);
            setInspectorTab("experiments");
          }}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}

      {/* Columns 2 & 3: Resizable Chat + Workspace Inspector */}
      <main className="flex-1 min-w-0 h-full">
        <ResizablePanelGroup orientation="horizontal" className="h-full w-full">
          <ResizablePanel defaultSize={inspectorOpen ? 50 : 100} minSize={34}>
            <ChatPane
              session={activeSession}
              health={health}
              providersState={providersState}
              modelsLoading={modelsLoading}
              isStreaming={Boolean(
                activeSession?.messages.some((m) => m.isStreaming)
              )}
              isUploading={pendingFiles.some(
                (item) => item.status === "uploading"
              )}
              sidebarCollapsed={sidebarCollapsed}
              inspectorOpen={inspectorOpen}
              greetingSeed={newChatCounter}
              pendingFiles={pendingFiles}
              draft={draft}
              onDraftChange={setDraft}
              onAddFiles={handleAddFiles}
              onRemovePendingFile={handleRemovePendingFile}
              onRetryPendingFile={retryPendingFile}
              onSend={handleSend}
              onStop={handleStop}
              onSelectModel={handleSelectModel}
              onRefreshModels={handleRefreshModels}
              onExpandSidebar={() => setSidebarCollapsed(false)}
              onToggleInspector={() => setInspectorOpen((v) => !v)}
              onNewProject={handleNewProject}
              pickingProject={pickingProject}
              onOpenGeneratedFile={handleOpenGeneratedFile}
              onOpenSettings={() => setSettingsOpen(true)}
            />
          </ResizablePanel>

          {inspectorOpen && (
            <>
              <ResizableHandle withHandle />
              <ResizablePanel defaultSize={50} minSize={28}>
                <InspectorPane
                  session={inspectorSession}
                  activeTab={inspectorTab}
                  onTabChange={handleInspectorTabChange}
                  selectedFile={selectedFile}
                  onSelectFile={handleOpenGeneratedFile}
                  onClearSelectedFile={handleClearSelectedFile}
                  onRefresh={() => {
                    if (activeSession) {
                      refreshSessionWorkspaceState(
                        activeSession.id,
                        activeSession.workspaceDir.startsWith("workspace/")
                          ? undefined
                          : activeSession.workspaceDir
                      );
                    }
                  }}
                />
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>
      </main>

      {/* Open Local Folder Dialog (Antigravity-style decoupled workspaceDir) */}
      <Dialog
        open={folderDialogOpen}
        onOpenChange={(open) => {
          setFolderDialogOpen(open);
          if (!open) setFolderError(null);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FolderOpen className="size-4 text-brand" />
              打开本地数据工作区目录
            </DialogTitle>
            <DialogDescription>
              输入任意本地文件夹路径作为本次会话的 <code className="font-mono">workspaceDir</code>。
              Agent 与 Python Kernel 将直接在该目录读写文件；留空则创建隔离的临时会话目录。
            </DialogDescription>
          </DialogHeader>
          {folderError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {folderError}
            </div>
          )}
          <div className="py-2">
            <Input
              value={folderInput}
              onChange={(e) => setFolderInput(e.target.value)}
              placeholder="例如 D:\04_Projects\my_dataset_folder"
              className="font-mono text-xs"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  setFolderDialogOpen(false);
                  setFolderError(null);
                  createNewSession(folderInput);
                }
              }}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setFolderDialogOpen(false);
                setFolderError(null);
              }}
            >
              取消
            </Button>
            <Button
              className="bg-brand text-brand-foreground hover:bg-brand/90"
              onClick={() => {
                setFolderDialogOpen(false);
                setFolderError(null);
                createNewSession(folderInput);
              }}
            >
              打开并新建会话
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Settings Modal */}
      <SettingsDialog
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        onUpdated={() => {
          void handleRefreshModels();
        }}
      />
    </div>
  );
}
