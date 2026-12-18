"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUp,
  ArrowUpRight,
  CheckCircle2,
  FileCode2,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Paperclip,
  RotateCw,
  Square,
  X,
} from "lucide-react";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import {
  Message,
  MessageContent,
  MessageResponse,
} from "@/components/ai-elements/message";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { UploadConflictPolicy } from "@/lib/api";
import {
  getDisplayAttachmentName,
  hasBlockingPendingAttachments,
  isEmptyFileAttachment,
  isRetryableAttachmentError,
  type PendingAttachment,
} from "@/lib/pending-uploads";
import type {
  BackendHealth,
  GeneratedFileRecord,
  ProvidersStateResponse,
  SessionRecord,
  ToolCallItem,
} from "@/lib/types";
import { ModelSelectorPopover } from "./model-selector-popover";

interface ChatPaneProps {
  session: SessionRecord | null;
  health: BackendHealth | null;
  providersState?: ProvidersStateResponse | null;
  modelsLoading?: boolean;
  isStreaming: boolean;
  isUploading?: boolean;
  sidebarCollapsed: boolean;
  inspectorOpen: boolean;
  pendingFiles: PendingAttachment[];
  draft: string;
  onDraftChange: (value: string) => void;
  onAddFiles: (files: File[]) => void;
  onRemovePendingFile: (id: string) => void;
  onRetryPendingFile: (
    id: string,
    conflictOverride?: UploadConflictPolicy
  ) => void;
  onSend: () => void;
  onStop: () => void;
  onExpandSidebar: () => void;
  onToggleInspector: () => void;
  onNewProject: () => void;
  pickingProject?: boolean;
  greetingSeed?: number;
  onOpenGeneratedFile: (file: GeneratedFileRecord) => void;
  onOpenSettings: () => void;
  onSelectModel?: (providerId: string, modelId: string) => Promise<void> | void;
  onRefreshModels?: () => Promise<void> | void;
}

const TOOL_LABELS: Record<string, string> = {
  execute_python: "execute_python · 有状态 Python 内核",
  inspect_dataset: "inspect_dataset · 数据集安全概览",
  update_plan: "update_plan · 更新任务计划",
  register_artifact: "register_artifact · 登记分析产物",
  read: "read · 读取文件",
  write: "write · 写入文件",
  edit: "edit · 编辑文件",
  bash: "bash · 终端命令",
};

function ToolCard({ tc }: { tc: ToolCallItem }) {
  const isPython = tc.name === "execute_python" && typeof tc.args?.code === "string";
  const [initialOpen] = useState(
    () => tc.state === "input-available" || tc.state === "output-error"
  );
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? (tc.state === "output-error" ? true : initialOpen);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setManualOpen(nextOpen);
  }, []);

  return (
    <Tool open={open} onOpenChange={handleOpenChange}>
      <ToolHeader
        type="dynamic-tool"
        toolName={tc.name}
        title={TOOL_LABELS[tc.name] ?? tc.name}
        state={tc.state}
      />
      <ToolContent>
        {isPython ? (
          <div className="space-y-2">
            <h4 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
              Python Code
            </h4>
            <CodeBlock code={String(tc.args.code)} language="python" />
          </div>
        ) : (
          <ToolInput input={tc.args} />
        )}
        {(tc.outputText || tc.errorText) && (
          <ToolOutput
            output={
              tc.outputText ? (
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-muted/60 p-3 font-mono text-xs leading-relaxed text-foreground/90">
                  {tc.outputText}
                </pre>
              ) : undefined
            }
            errorText={tc.errorText}
          />
        )}
      </ToolContent>
    </Tool>
  );
}

const EMPTY_GREETINGS = [
  "What data are we exploring today?",
  "Ready to uncover the story in your data?",
  "Drop a dataset, let's find the signal.",
  "What hypothesis shall we test first?",
  "Turn raw numbers into clear answers.",
  "Got a messy CSV? Hand it over.",
  "Where shall we start investigating?",
  "Ready for a fresh experiment?",
  "Bring a question, we'll build the proof.",
  "Curious about a pattern? Let's dig in.",
  "Which dataset is on the bench today?",
  "Let's plot something illuminating.",
  "What are we modeling today?",
  "Start with a question, end with a chart.",
  "Let's slice, test, and verify.",
  "Numbers not adding up? Let's check.",
  "Time to test a bold hypothesis.",
  "What should PiLab analyze next?",
  "From raw tables to real insight.",
  "Ready to explore a new angle?",
  "Let's see what the data reveals.",
  "What puzzle are we solving today?",
  "Load a table, let's get curious.",
  "Ready when you are — ask anything.",
] as const;

function buildShuffledGreetingIndices(
  length: number,
  avoidNext: number | null
): number[] {
  const indices = Array.from({ length }, (_, idx) => idx);
  for (let i = indices.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [indices[i], indices[j]] = [indices[j], indices[i]];
  }
  // Pop occurs from the end of the array; ensure it never repeats the previous greeting
  if (length > 1 && avoidNext !== null && indices[length - 1] === avoidNext) {
    const swapIdx = Math.floor(Math.random() * (length - 1));
    [indices[length - 1], indices[swapIdx]] = [
      indices[swapIdx],
      indices[length - 1],
    ];
  }
  return indices;
}

function getGeneratedFileIcon(file: GeneratedFileRecord) {
  if (
    file.kind === "figure" ||
    /\.(png|jpe?g|gif|svg|webp|bmp)$/i.test(file.path)
  ) {
    return ImageIcon;
  }
  if (
    file.kind === "data" ||
    /\.(csv|tsv|xlsx|xls|parquet)$/i.test(file.path)
  ) {
    return FileSpreadsheet;
  }
  if (
    file.kind === "code" ||
    /\.(py|js|ts|tsx|jsx|json|jsonl|yaml|yml|sh|sql)$/i.test(file.path)
  ) {
    return FileCode2;
  }
  return FileText;
}

export function ChatPane({
  session,
  health,
  providersState,
  modelsLoading,
  isStreaming,
  isUploading = false,
  sidebarCollapsed,
  inspectorOpen,
  pendingFiles,
  draft,
  onDraftChange,
  onAddFiles,
  onRemovePendingFile,
  onRetryPendingFile,
  onSend,
  onStop,
  onExpandSidebar,
  onToggleInspector,
  onNewProject,
  pickingProject,
  greetingSeed = 0,
  onOpenGeneratedFile,
  onOpenSettings,
  onSelectModel,
  onRefreshModels,
}: ChatPaneProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const greetingBagRef = useRef<number[]>([]);
  const lastGreetingIdxRef = useRef<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [greeting, setGreeting] = useState<string | null>(null);

  const isEmptyConversation = !session || session.messages.length === 0;
  const emptyGreetingKey = isEmptyConversation
    ? `${session?.id ?? "__no_session__"}::${greetingSeed}`
    : null;

  useEffect(() => {
    if (emptyGreetingKey === null) return;
    const frameId = window.requestAnimationFrame(() => {
      if (greetingBagRef.current.length === 0) {
        greetingBagRef.current = buildShuffledGreetingIndices(
          EMPTY_GREETINGS.length,
          lastGreetingIdxRef.current
        );
      }
      const next = greetingBagRef.current.pop();
      if (next !== undefined) {
        lastGreetingIdxRef.current = next;
        setGreeting(EMPTY_GREETINGS[next]);
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [emptyGreetingKey]);

  useEffect(() => {
    if (greetingSeed > 0) {
      textareaRef.current?.focus();
    }
  }, [greetingSeed]);

  const hasBlockingAttachments = hasBlockingPendingAttachments(pendingFiles);
  const canSend =
    !isStreaming &&
    !isUploading &&
    session?.deletion !== "pending" &&
    !hasBlockingAttachments &&
    (Boolean(draft.trim()) || pendingFiles.length > 0);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        if (canSend) {
          onSend();
        }
      }
    },
    [canSend, onSend]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setIsDragging(false);
      const dropped = Array.from(e.dataTransfer.files);
      if (dropped.length > 0) {
        onAddFiles(dropped);
      }
    },
    [onAddFiles]
  );

  return (
    <section
      className="relative flex h-full min-w-0 flex-col bg-background"
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={handleDrop}
    >
      {/* Top breadcrumb header matching Antigravity */}
      <header className="flex h-11 shrink-0 items-center justify-between border-b border-border px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          {sidebarCollapsed && (
            <Button
              variant="ghost"
              size="icon"
              className="size-7 text-muted-foreground hover:text-foreground"
              onClick={onExpandSidebar}
              aria-label="展开侧边栏"
            >
              <PanelLeftOpen className="size-4" />
            </Button>
          )}
          <button
            type="button"
            onClick={onNewProject}
            disabled={pickingProject}
            className="flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground transition-colors disabled:opacity-50"
            title={session?.workspaceDir ?? "新建项目并选择本地数据工作区目录"}
          >
            <FolderOpen className="size-3.5 shrink-0" />
            <span className="truncate max-w-[140px]">
              {session?.workspaceName ?? "临时会话"}
            </span>
          </button>
          <span className="text-muted-foreground/40 text-xs">/</span>
          <h1 className="truncate text-xs font-medium text-foreground">
            {session?.title ?? "新数据科学对话"}
          </h1>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {session && (
            <Badge
              variant="outline"
              className={cn(
                "h-5 px-2 text-[10px] font-mono",
                session.mode === "full"
                  ? "border-brand/40 text-brand bg-brand/10"
                  : "border-muted-foreground/30 text-muted-foreground"
              )}
            >
              {session.mode.replace("-", " ").toUpperCase()}
            </Badge>
          )}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 text-muted-foreground hover:text-foreground"
                  onClick={onToggleInspector}
                  aria-label="切换右侧检视栏"
                >
                  {inspectorOpen ? (
                    <PanelRightClose className="size-4" />
                  ) : (
                    <PanelRightOpen className="size-4" />
                  )}
                </Button>
              }
            />
            <TooltipContent side="bottom">
              {inspectorOpen ? "隐藏右侧产物栏" : "显示右侧产物栏"}
            </TooltipContent>
          </Tooltip>
        </div>
      </header>

      {/* Drag-and-drop overlay */}
      {isDragging && (
        <div className="pointer-events-none absolute inset-3 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-brand bg-background/85 backdrop-blur-xs">
          <div className="flex flex-col items-center gap-2 text-center">
            <FileSpreadsheet className="size-10 text-brand" />
            <p className="text-sm font-medium">松开即可上传 CSV / Excel 数据集</p>
            <p className="text-xs text-muted-foreground">
              {session?.workspaceDir
                ? `文件将直接写入当前工作区：${session.workspaceDir}`
                : "松开后将自动创建新会话并上传数据集"}
            </p>
          </div>
        </div>
      )}

      {/* Streaming conversation feed powered by Vercel AI Elements */}
      {isEmptyConversation ? (
        <div className="flex flex-1 min-h-0 flex-col items-center justify-center px-6 pb-8 text-center">
          <p
            data-testid="empty-greeting"
            className={cn(
              "min-h-8 max-w-xl text-xl font-medium tracking-tight text-foreground/90 transition-opacity duration-300 sm:text-2xl",
              greeting ? "opacity-100" : "opacity-0"
            )}
          >
            {greeting ?? "\u00A0"}
          </p>
        </div>
      ) : (
        <Conversation className="flex-1 min-h-0">
          <ConversationContent className="mx-auto w-full max-w-3xl gap-6 px-5 py-6">
            {session.messages.map((msg) => (
              <Message key={msg.id} from={msg.role}>
                {msg.role === "user" ? (
                  <MessageContent className="rounded-2xl border border-border/70 bg-secondary/90 px-4 py-3 text-sm leading-relaxed">
                    {msg.attachments && msg.attachments.length > 0 && (
                      <div className="mb-1.5 flex flex-wrap gap-1.5">
                        {msg.attachments.map((name, idx) => (
                          <span
                            key={`${name}-${idx}`}
                            className="inline-flex items-center gap-1 rounded-md border border-border bg-background/80 px-2 py-0.5 font-mono text-[11px] text-foreground/85"
                          >
                            <FileSpreadsheet className="size-3 text-brand" />
                            {name}
                          </span>
                        ))}
                      </div>
                    )}
                    <p className="whitespace-pre-wrap">{msg.content}</p>
                  </MessageContent>
                ) : (
                  <div className="flex w-full flex-col gap-3">
                    {msg.reasoning && (
                      <Reasoning
                        isStreaming={Boolean(msg.isReasoningStreaming)}
                        duration={msg.reasoningDurationSec}
                        className="mb-0"
                      >
                        <ReasoningTrigger
                          getThinkingMessage={(streaming, duration) =>
                            streaming ? (
                              <span className="text-xs text-brand">正在思考与规划…</span>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                已思考 {duration ?? 3}s
                              </span>
                            )
                          }
                        />
                        <ReasoningContent className="mt-2 rounded-xl border border-border/70 bg-card/70 p-3 text-xs leading-relaxed">
                          {msg.reasoning}
                        </ReasoningContent>
                      </Reasoning>
                    )}

                    {msg.toolCalls && msg.toolCalls.length > 0 && (
                      <div className="space-y-2">
                        {msg.toolCalls.map((tc) => (
                          <ToolCard key={tc.id} tc={tc} />
                        ))}
                      </div>
                    )}

                    {msg.content && (
                      <MessageContent className="w-full max-w-none bg-transparent p-0 text-sm leading-relaxed">
                        <MessageResponse isAnimating={Boolean(msg.isStreaming)}>
                          {msg.content}
                        </MessageResponse>
                      </MessageContent>
                    )}

                    {msg.generatedFiles && msg.generatedFiles.length > 0 && (
                      <div
                        className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border/50 pt-2"
                        data-testid="generated-files-links"
                      >
                        {msg.generatedFiles.map((file) => {
                          const FileIcon = getGeneratedFileIcon(file);
                          return (
                            <button
                              key={file.path}
                              type="button"
                              onClick={() => onOpenGeneratedFile(file)}
                              title={file.path}
                              className="group inline-flex max-w-full items-center gap-1.5 text-left text-xs text-brand hover:text-brand/85 hover:underline underline-offset-4 transition-colors cursor-pointer"
                            >
                              <FileIcon className="size-3.5 shrink-0 opacity-90" />
                              <span className="truncate font-medium">
                                {file.title || file.name}
                              </span>
                              <ArrowUpRight className="size-3 shrink-0 opacity-60 transition-opacity group-hover:opacity-100" />
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </Message>
            ))}
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>
      )}

      {/* Floating rounded composer box inspired by Antigravity client */}
      <div className="shrink-0 px-4 pb-4 pt-1">
        <div className="mx-auto w-full max-w-3xl">
          <div className="rounded-2xl border border-input bg-card shadow-sm transition-colors focus-within:border-brand/60">
            {/* Pending file attachments */}
            {pendingFiles.length > 0 && (
              <div
                className="flex flex-wrap gap-1.5 px-3 pt-2.5"
                data-testid="pending-attachments"
              >
                {pendingFiles.map((item) => {
                  const displayName = getDisplayAttachmentName(item);
                  const isConflict = item.status === "conflict";
                  const isError = item.status === "error";
                  const isUploaded = item.status === "uploaded";
                  const isItemUploading = item.status === "uploading";
                  const isEmpty = isEmptyFileAttachment(item);
                  const canRetry = isRetryableAttachmentError(item);

                  if (isConflict || isError) {
                    return (
                      <div
                        key={item.id}
                        data-testid="pending-attachment-item"
                        data-status={item.status}
                        role="alert"
                        className={cn(
                          "flex w-full flex-col gap-2 rounded-xl border px-3 py-2 text-xs",
                          isConflict
                            ? "border-amber-500/40 bg-amber-500/10 text-foreground"
                            : "border-destructive/40 bg-destructive/10 text-foreground"
                        )}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            {isConflict ? (
                              <AlertTriangle className="size-3.5 shrink-0 text-amber-500" />
                            ) : (
                              <AlertCircle className="size-3.5 shrink-0 text-destructive" />
                            )}
                            <span
                              className="truncate font-mono text-[11px] font-medium"
                              title={item.file.name}
                            >
                              {item.file.name}
                            </span>
                            <span
                              data-testid="attachment-status"
                              className={cn(
                                "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                                isConflict
                                  ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                                  : "bg-destructive/20 text-destructive"
                              )}
                            >
                              {isConflict
                                ? "同名冲突"
                                : isEmpty
                                  ? "空文件"
                                  : "上传失败"}
                            </span>
                          </div>
                          <button
                            type="button"
                            data-testid="attachment-remove"
                            onClick={() => onRemovePendingFile(item.id)}
                            className="shrink-0 text-muted-foreground hover:text-foreground"
                            aria-label={`移除附件 ${item.file.name}`}
                          >
                            <X className="size-3.5" />
                          </button>
                        </div>

                        {item.errorMessage && (
                          <p
                            className={cn(
                              "text-[11px] leading-relaxed",
                              isConflict
                                ? "text-amber-800 dark:text-amber-200/90"
                                : "text-destructive"
                            )}
                          >
                            {item.errorMessage}
                          </p>
                        )}

                        <div className="flex flex-wrap items-center gap-1.5">
                          {isConflict && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid="attachment-conflict-rename"
                                disabled={isUploading}
                                onClick={() =>
                                  onRetryPendingFile(item.id, "rename")
                                }
                                title={
                                  item.suggestedFilename
                                    ? `另存为 ${item.suggestedFilename}`
                                    : "自动重命名并另存为新文件"
                                }
                                className="h-6 rounded-md border-amber-500/40 bg-background/90 px-2 text-[11px] hover:bg-background"
                              >
                                另存为新文件
                                {item.suggestedFilename
                                  ? ` (${item.suggestedFilename})`
                                  : ""}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="destructive"
                                data-testid="attachment-conflict-overwrite"
                                disabled={isUploading}
                                onClick={() =>
                                  onRetryPendingFile(item.id, "overwrite")
                                }
                                className="h-6 rounded-md px-2 text-[11px]"
                              >
                                确认覆盖
                              </Button>
                            </>
                          )}
                          {canRetry && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              data-testid="attachment-retry"
                              disabled={isUploading}
                              onClick={() => onRetryPendingFile(item.id)}
                              className="h-6 gap-1 rounded-md border-destructive/40 bg-background/90 px-2 text-[11px] hover:bg-background"
                            >
                              <RotateCw className="size-3" />
                              重试
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  }

                  const uploadedLabel =
                    item.resolution === "renamed" ||
                    (item.uploadedFilename &&
                      item.uploadedFilename !== item.file.name)
                      ? "已另存"
                      : item.resolution === "overwritten"
                        ? "已覆盖"
                        : "已上传";

                  return (
                    <span
                      key={item.id}
                      data-testid="pending-attachment-item"
                      data-status={item.status}
                      title={
                        item.uploadedFilename &&
                        item.uploadedFilename !== item.file.name
                          ? `${item.file.name} → ${item.uploadedFilename}`
                          : displayName
                      }
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs",
                        isUploaded
                          ? "border-emerald-500/35 bg-emerald-500/10 text-foreground"
                          : isItemUploading
                            ? "border-brand/40 bg-brand/5 text-foreground"
                            : "border-border bg-background"
                      )}
                    >
                      {isItemUploading ? (
                        <Loader2 className="size-3.5 animate-spin text-brand" />
                      ) : isUploaded ? (
                        <CheckCircle2 className="size-3.5 text-emerald-500" />
                      ) : (
                        <FileSpreadsheet className="size-3.5 text-brand" />
                      )}
                      <span className="max-w-[200px] truncate font-mono text-[11px]">
                        {displayName}
                      </span>
                      {isItemUploading && (
                        <span
                          data-testid="attachment-status"
                          className="text-[10px] text-muted-foreground"
                        >
                          上传中…
                        </span>
                      )}
                      {isUploaded && (
                        <span
                          data-testid="attachment-status"
                          className="text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                        >
                          {uploadedLabel}
                        </span>
                      )}
                      <button
                        type="button"
                        data-testid="attachment-remove"
                        onClick={() => onRemovePendingFile(item.id)}
                        className="text-muted-foreground hover:text-foreground"
                        aria-label={`移除附件 ${displayName}`}
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}

            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => onDraftChange(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={2}
              placeholder="Ask PiLab"
              className="w-full resize-none bg-transparent px-4 pt-3 pb-2 text-sm text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
            />

            <div className="flex items-center justify-between px-3 pb-2.5">
              <div className="flex items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.tsv,.xlsx,.xls,.parquet,.json"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    if (files.length > 0) onAddFiles(files);
                    e.target.value = "";
                  }}
                />
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-7 rounded-full text-muted-foreground hover:text-foreground"
                        onClick={() => fileInputRef.current?.click()}
                        aria-label="上传数据集文件"
                      >
                        <Paperclip className="size-3.5" />
                      </Button>
                    }
                  />
                  <TooltipContent>上传 CSV / Excel 数据集</TooltipContent>
                </Tooltip>

                <ModelSelectorPopover
                  health={health}
                  providersState={providersState}
                  modelsLoading={modelsLoading}
                  onSelectModel={onSelectModel}
                  onRefreshModels={onRefreshModels}
                  onOpenSettings={onOpenSettings}
                />
              </div>

              <div className="flex items-center gap-2">
                {isStreaming ? (
                  <Button
                    type="button"
                    size="icon"
                    onClick={onStop}
                    className="size-8 rounded-full bg-destructive text-white hover:bg-destructive/90"
                    aria-label="停止生成"
                  >
                    <Square className="size-3.5 fill-current" />
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="icon"
                    onClick={onSend}
                    disabled={!canSend}
                    title={
                      hasBlockingAttachments
                        ? "请先处理文件冲突或移除空文件后再发送"
                        : isUploading
                          ? "正在上传文件…"
                          : "发送消息"
                    }
                    className="size-8 rounded-full bg-brand text-brand-foreground hover:bg-brand/90 disabled:opacity-40"
                    aria-label={isUploading ? "正在上传文件" : "发送消息"}
                  >
                    {isUploading ? (
                      <Loader2 className="size-4 animate-spin" />
                    ) : (
                      <ArrowUp className="size-4" />
                    )}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
