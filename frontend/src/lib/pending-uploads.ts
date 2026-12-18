import {
  UploadFileError,
  uploadSessionFile,
  type UploadConflictPolicy,
  type UploadResolution,
  type UploadSessionFileOptions,
  type UploadSessionFileResponse,
} from "./api";

export const EMPTY_FILE_ERROR_MESSAGE =
  "空文件（0 字节）无法上传，请检查后重新选择";

export type PendingAttachmentStatus =
  | "pending"
  | "uploading"
  | "uploaded"
  | "conflict"
  | "error";

export interface PendingAttachment {
  id: string;
  file: File;
  status: PendingAttachmentStatus;
  /** Actual filename saved by the backend (may differ when renamed). */
  uploadedFilename?: string;
  /** Session ID that accepted this uploaded file. */
  uploadedSessionId?: string;
  errorMessage?: string;
  errorCode?: string;
  suggestedFilename?: string;
  conflictPolicy?: UploadConflictPolicy;
  resolution?: UploadResolution;
}

export type UploadFileFn = (
  sessionId: string,
  file: File,
  options?: UploadSessionFileOptions
) => Promise<UploadSessionFileResponse>;

let attachmentCounter = 0;

function nextAttachmentId(): string {
  attachmentCounter += 1;
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return `att_${globalThis.crypto.randomUUID()}`;
  }
  return `att_${Date.now()}_${attachmentCounter}`;
}

export function createPendingAttachment(
  file: File,
  id = nextAttachmentId()
): PendingAttachment {
  if (file.size === 0) {
    return {
      id,
      file,
      status: "error",
      errorCode: "EMPTY_FILE",
      errorMessage: EMPTY_FILE_ERROR_MESSAGE,
    };
  }
  return {
    id,
    file,
    status: "pending",
  };
}

export function createPendingAttachments(files: File[]): PendingAttachment[] {
  return files.map((file) => createPendingAttachment(file));
}

export function isAttachmentUploadedForSession(
  item: PendingAttachment,
  sessionId: string
): boolean {
  return (
    item.status === "uploaded" &&
    (!item.uploadedSessionId || item.uploadedSessionId === sessionId)
  );
}

export function isEmptyFileAttachment(item: PendingAttachment): boolean {
  return item.file.size === 0 || item.errorCode === "EMPTY_FILE";
}

export function isRetryableAttachmentError(item: PendingAttachment): boolean {
  return item.status === "error" && !isEmptyFileAttachment(item);
}

export function hasBlockingPendingAttachments(
  items: PendingAttachment[]
): boolean {
  return items.some(
    (item) => item.status === "conflict" || isEmptyFileAttachment(item)
  );
}

export function getDisplayAttachmentName(item: PendingAttachment): string {
  return item.uploadedFilename || item.file.name;
}

export function classifyUploadError(
  err: unknown,
  fallbackFilename: string
): Pick<
  PendingAttachment,
  "status" | "errorCode" | "errorMessage" | "suggestedFilename"
> {
  if (err instanceof UploadFileError) {
    if (err.code === "FILE_EXISTS" || (err.status === 409 && !err.code)) {
      const targetName = err.filename || fallbackFilename;
      const msg = err.suggestedFilename
        ? `工作区已存在「${targetName}」，可另存为「${err.suggestedFilename}」或确认覆盖`
        : err.message || `工作区已存在同名文件「${targetName}」`;
      return {
        status: "conflict",
        errorCode: "FILE_EXISTS",
        errorMessage: msg,
        suggestedFilename: err.suggestedFilename,
      };
    }

    if (err.code === "EMPTY_FILE") {
      return {
        status: "error",
        errorCode: "EMPTY_FILE",
        errorMessage: EMPTY_FILE_ERROR_MESSAGE,
        suggestedFilename: undefined,
      };
    }

    return {
      status: "error",
      errorCode: err.code || `HTTP_${err.status}`,
      errorMessage: err.message || `上传失败 (HTTP ${err.status})`,
      suggestedFilename: undefined,
    };
  }

  const rawMsg = err instanceof Error ? err.message : String(err ?? "");
  return {
    status: "error",
    errorCode: "NETWORK_ERROR",
    errorMessage: rawMsg
      ? `上传失败：${rawMsg}`
      : "上传失败，请检查网络连接或后端服务后重试",
    suggestedFilename: undefined,
  };
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    err instanceof Error &&
    (err.name === "AbortError" ||
      err.message.toLowerCase().includes("aborted"))
  );
}

export interface UploadSingleAttachmentResult {
  ok: boolean;
  aborted: boolean;
  attachment: PendingAttachment;
}

export async function uploadSinglePendingAttachment(params: {
  item: PendingAttachment;
  sessionId: string;
  workspaceDir?: string;
  conflict?: UploadConflictPolicy;
  signal?: AbortSignal;
  uploader?: UploadFileFn;
  onUpdate: (
    id: string,
    updater: (prev: PendingAttachment) => PendingAttachment
  ) => void;
}): Promise<UploadSingleAttachmentResult> {
  const {
    item,
    sessionId,
    workspaceDir,
    conflict,
    signal,
    uploader = uploadSessionFile,
    onUpdate,
  } = params;

  if (item.file.size === 0) {
    const emptyState: PendingAttachment = {
      ...item,
      status: "error",
      errorCode: "EMPTY_FILE",
      errorMessage: EMPTY_FILE_ERROR_MESSAGE,
      suggestedFilename: undefined,
    };
    onUpdate(item.id, () => emptyState);
    return { ok: false, aborted: false, attachment: emptyState };
  }

  const reusableConflictPolicy =
    item.uploadedSessionId && item.uploadedSessionId !== sessionId
      ? undefined
      : item.conflictPolicy;
  const effectiveConflict = conflict ?? reusableConflictPolicy;
  const previousStatus: PendingAttachmentStatus =
    item.status === "uploading" ? "pending" : item.status;

  onUpdate(item.id, (prev) => ({
    ...prev,
    status: "uploading",
    conflictPolicy: effectiveConflict,
    errorMessage: undefined,
  }));

  try {
    const res = await uploader(sessionId, item.file, {
      workspaceDir,
      conflict: effectiveConflict,
      signal,
    });

    if (signal?.aborted) {
      const reverted: PendingAttachment = {
        ...item,
        status: previousStatus,
      };
      onUpdate(item.id, (prev) => ({
        ...prev,
        status: previousStatus,
      }));
      return { ok: false, aborted: true, attachment: reverted };
    }

    const uploaded: PendingAttachment = {
      ...item,
      status: "uploaded",
      uploadedFilename: res.filename || item.file.name,
      uploadedSessionId: sessionId,
      resolution: res.resolution,
      conflictPolicy: effectiveConflict,
      errorMessage: undefined,
      errorCode: undefined,
      suggestedFilename: undefined,
    };
    onUpdate(item.id, () => uploaded);
    return { ok: true, aborted: false, attachment: uploaded };
  } catch (err) {
    if (isAbortError(err, signal)) {
      const reverted: PendingAttachment = {
        ...item,
        status: previousStatus,
      };
      onUpdate(item.id, (prev) => ({
        ...prev,
        status: previousStatus,
      }));
      return { ok: false, aborted: true, attachment: reverted };
    }

    const classified = classifyUploadError(err, item.file.name);
    const failed: PendingAttachment = {
      ...item,
      ...classified,
      uploadedFilename: undefined,
      uploadedSessionId: undefined,
      resolution: undefined,
      conflictPolicy:
        classified.status === "conflict" ? undefined : effectiveConflict,
    };
    onUpdate(item.id, () => failed);
    return { ok: false, aborted: false, attachment: failed };
  }
}

export interface UploadBatchForSendResult {
  ok: boolean;
  aborted: boolean;
  uploadedNames: string[];
  uploadedIds: string[];
}

export async function uploadPendingAttachmentsForSend(params: {
  items: PendingAttachment[];
  sessionId: string;
  workspaceDir?: string;
  signal?: AbortSignal;
  uploader?: UploadFileFn;
  onUpdate: (
    id: string,
    updater: (prev: PendingAttachment) => PendingAttachment
  ) => void;
}): Promise<UploadBatchForSendResult> {
  const { items, sessionId, workspaceDir, signal, uploader, onUpdate } = params;

  const uploadedNames: string[] = [];
  const uploadedIds: string[] = [];
  let hasFailure = false;

  for (const item of items) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, uploadedNames: [], uploadedIds: [] };
    }

    if (isAttachmentUploadedForSession(item, sessionId)) {
      uploadedNames.push(getDisplayAttachmentName(item));
      uploadedIds.push(item.id);
      continue;
    }

    if (item.status === "conflict") {
      hasFailure = true;
      continue;
    }

    if (isEmptyFileAttachment(item)) {
      onUpdate(item.id, (prev) => ({
        ...prev,
        status: "error",
        errorCode: "EMPTY_FILE",
        errorMessage: EMPTY_FILE_ERROR_MESSAGE,
        suggestedFilename: undefined,
      }));
      hasFailure = true;
      continue;
    }

    const res = await uploadSinglePendingAttachment({
      item,
      sessionId,
      workspaceDir,
      signal,
      uploader,
      onUpdate,
    });

    if (res.aborted || signal?.aborted) {
      return { ok: false, aborted: true, uploadedNames: [], uploadedIds: [] };
    }

    if (res.ok) {
      uploadedNames.push(getDisplayAttachmentName(res.attachment));
      uploadedIds.push(item.id);
    } else {
      hasFailure = true;
    }
  }

  if (hasFailure) {
    return { ok: false, aborted: false, uploadedNames: [], uploadedIds: [] };
  }

  return {
    ok: true,
    aborted: false,
    uploadedNames,
    uploadedIds,
  };
}

export function buildSendMessagePayload(
  trimmedDraft: string,
  uploadedNames: string[]
): {
  finalPrompt: string;
  userContent: string;
  attachments?: string[];
} {
  const finalPrompt =
    uploadedNames.length > 0
      ? `Uploaded dataset file(s) in workspace: ${uploadedNames.join(", ")}.\n\n${trimmedDraft || "请先概览数据集并制定完整数据科学分析计划。"}`
      : trimmedDraft;

  return {
    finalPrompt,
    userContent:
      trimmedDraft || `已上传数据集：${uploadedNames.join(", ")}`,
    attachments: uploadedNames.length > 0 ? uploadedNames : undefined,
  };
}
