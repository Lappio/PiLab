import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveSafeWorkspacePath } from "../config.js";

export type UploadConflictPolicy = "reject" | "rename" | "overwrite";
export type UploadResolution = "created" | "renamed" | "overwritten";
export type UploadErrorCode =
  | "EMPTY_FILE"
  | "FILE_EXISTS"
  | "INVALID_CONFLICT_POLICY"
  | "INVALID_FILENAME"
  | "TARGET_IS_DIRECTORY";

export interface UploadErrorDetails {
  filename?: string;
  suggestedFilename?: string;
  conflict?: unknown;
}

export class UploadError extends Error {
  readonly statusCode: number;
  readonly code: UploadErrorCode;
  readonly filename?: string;
  readonly suggestedFilename?: string;
  readonly conflict?: unknown;

  constructor(
    statusCode: number,
    code: UploadErrorCode,
    message: string,
    details: UploadErrorDetails = {},
  ) {
    super(message);
    this.name = "UploadError";
    this.statusCode = statusCode;
    this.code = code;
    this.filename = details.filename;
    this.suggestedFilename = details.suggestedFilename;
    this.conflict = details.conflict;
  }

  toResponseBody(): Record<string, unknown> {
    return {
      error: this.message,
      code: this.code,
      ...(this.filename !== undefined ? { filename: this.filename } : {}),
      ...(this.suggestedFilename !== undefined
        ? { suggestedFilename: this.suggestedFilename }
        : {}),
      ...(this.conflict !== undefined ? { conflict: this.conflict } : {}),
    };
  }
}

const VALID_CONFLICT_POLICIES = new Set<UploadConflictPolicy>(["reject", "rename", "overwrite"]);
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const MAX_RENAME_ATTEMPTS = 10_000;

export function parseConflictPolicy(raw: unknown): UploadConflictPolicy {
  if (raw === undefined || raw === null) {
    return "reject";
  }
  if (typeof raw === "string" && VALID_CONFLICT_POLICIES.has(raw as UploadConflictPolicy)) {
    return raw as UploadConflictPolicy;
  }
  throw new UploadError(
    400,
    "INVALID_CONFLICT_POLICY",
    `Invalid conflict policy "${String(raw)}". Expected one of: reject, rename, overwrite.`,
    { conflict: raw },
  );
}

export function validateUploadFilename(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new UploadError(400, "INVALID_FILENAME", "Missing or invalid filename.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new UploadError(400, "INVALID_FILENAME", "Filename cannot be empty.", {
      filename: raw,
    });
  }
  if (CONTROL_CHAR_REGEX.test(raw)) {
    throw new UploadError(
      400,
      "INVALID_FILENAME",
      `Filename "${raw}" contains illegal control characters.`,
      { filename: raw },
    );
  }
  if (raw.includes("/") || raw.includes("\\")) {
    throw new UploadError(
      400,
      "INVALID_FILENAME",
      `Filename "${raw}" must not contain path separators or directory traversal.`,
      { filename: raw },
    );
  }
  if (trimmed === "." || trimmed === "..") {
    throw new UploadError(
      400,
      "INVALID_FILENAME",
      `Filename "${raw}" is not allowed.`,
      { filename: raw },
    );
  }
  return raw;
}

export function formatNumberedFilename(filename: string, index: number): string {
  const rawExt = path.extname(filename);
  const ext = rawExt === "." ? "" : rawExt;
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  return `${stem} (${index})${ext}`;
}

function safeLstat(filePath: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Best-effort cleanup; ignore ENOENT.
    }
  }
}

function resolveDirectChildPath(workspaceDir: string, filename: string): string {
  const root = path.resolve(workspaceDir);
  let candidate: string;
  try {
    candidate = resolveSafeWorkspacePath(root, filename);
  } catch {
    throw new UploadError(
      400,
      "INVALID_FILENAME",
      `Filename "${filename}" escapes the session workspace.`,
      { filename },
    );
  }
  if (path.dirname(candidate) !== root || path.basename(candidate) !== filename) {
    throw new UploadError(
      400,
      "INVALID_FILENAME",
      `Filename "${filename}" must refer to a single file inside the workspace.`,
      { filename },
    );
  }
  return candidate;
}

export function findNextAvailableFilename(
  workspaceDir: string,
  filename: string,
  startIndex = 2,
): string {
  for (let index = startIndex; index < startIndex + MAX_RENAME_ATTEMPTS; index++) {
    const candidate = formatNumberedFilename(filename, index);
    const candidatePath = resolveDirectChildPath(workspaceDir, candidate);
    if (safeLstat(candidatePath) === null) {
      return candidate;
    }
  }
  throw new Error(`Could not find an available filename for "${filename}".`);
}

function createTempFilePath(workspaceDir: string): string {
  const token = crypto.randomBytes(8).toString("hex");
  return path.join(workspaceDir, `.pilab-upload-${process.pid}-${token}.tmp`);
}

function isLinkUnsupportedError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "ENOSYS" || code === "ENOTSUP" || code === "EXDEV";
}

function publishNewFileFromTemp(tmpPath: string, dstPath: string, buffer: Buffer): void {
  try {
    fs.linkSync(tmpPath, dstPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw err;
    }
    if (isLinkUnsupportedError(err)) {
      fs.writeFileSync(dstPath, buffer, { flag: "wx" });
      return;
    }
    throw err;
  }
}

export interface SaveUploadOptions {
  workspaceDir: string;
  filename: unknown;
  buffer: Buffer;
  conflict?: unknown;
  /** Internal test hook: custom atomic overwrite implementation for simulating write/rename failures. */
  _writeTemp?: (tmpPath: string, buffer: Buffer) => void;
  _renameTemp?: (tmpPath: string, dstPath: string) => void;
}

export interface SaveUploadResult {
  filename: string;
  originalFilename?: string;
  resolution: UploadResolution;
  size_bytes: number;
}

export function saveUploadedFile(options: SaveUploadOptions): SaveUploadResult {
  const safeFilename = validateUploadFilename(options.filename);
  const policy = parseConflictPolicy(options.conflict);

  if (options.buffer.length === 0) {
    throw new UploadError(
      400,
      "EMPTY_FILE",
      `Cannot upload empty file "${safeFilename}" (0 bytes).`,
      { filename: safeFilename },
    );
  }

  const workspaceDir = path.resolve(options.workspaceDir);
  const dstPath = resolveDirectChildPath(workspaceDir, safeFilename);
  fs.mkdirSync(workspaceDir, { recursive: true });

  const writeTemp =
    options._writeTemp ??
    ((tmpPath: string, buf: Buffer) => {
      fs.writeFileSync(tmpPath, buf, { flag: "wx" });
    });
  const renameTemp =
    options._renameTemp ??
    ((tmpPath: string, targetPath: string) => {
      fs.renameSync(tmpPath, targetPath);
    });

  if (policy === "reject") {
    if (safeLstat(dstPath) !== null) {
      const suggestedFilename = findNextAvailableFilename(workspaceDir, safeFilename);
      throw new UploadError(
        409,
        "FILE_EXISTS",
        `File "${safeFilename}" already exists in this session workspace.`,
        { filename: safeFilename, suggestedFilename },
      );
    }

    const tmpPath = createTempFilePath(workspaceDir);
    try {
      writeTemp(tmpPath, options.buffer);
      try {
        publishNewFileFromTemp(tmpPath, dstPath, options.buffer);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          const suggestedFilename = findNextAvailableFilename(workspaceDir, safeFilename);
          throw new UploadError(
            409,
            "FILE_EXISTS",
            `File "${safeFilename}" already exists in this session workspace.`,
            { filename: safeFilename, suggestedFilename },
          );
        }
        throw err;
      }
    } finally {
      safeUnlink(tmpPath);
    }

    return {
      filename: safeFilename,
      resolution: "created",
      size_bytes: options.buffer.length,
    };
  }

  if (policy === "rename") {
    const tmpPath = createTempFilePath(workspaceDir);
    try {
      writeTemp(tmpPath, options.buffer);
      for (let attempt = 1; attempt <= MAX_RENAME_ATTEMPTS + 1; attempt++) {
        const candidate =
          attempt === 1 ? safeFilename : formatNumberedFilename(safeFilename, attempt);
        const candidatePath = resolveDirectChildPath(workspaceDir, candidate);
        try {
          publishNewFileFromTemp(tmpPath, candidatePath, options.buffer);
          return {
            filename: candidate,
            originalFilename: safeFilename,
            resolution: attempt === 1 ? "created" : "renamed",
            size_bytes: options.buffer.length,
          };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "EEXIST") {
            continue;
          }
          throw err;
        }
      }
      throw new Error(`Could not allocate a unique filename for "${safeFilename}".`);
    } finally {
      safeUnlink(tmpPath);
    }
  }

  // policy === "overwrite"
  const existingStat = safeLstat(dstPath);
  if (existingStat?.isDirectory()) {
    throw new UploadError(
      409,
      "TARGET_IS_DIRECTORY",
      `Cannot overwrite directory "${safeFilename}".`,
      { filename: safeFilename },
    );
  }
  const existedBefore = existingStat !== null;

  const tmpPath = createTempFilePath(workspaceDir);
  let renamed = false;
  try {
    writeTemp(tmpPath, options.buffer);
    renameTemp(tmpPath, dstPath);
    renamed = true;
  } finally {
    if (!renamed) {
      safeUnlink(tmpPath);
    }
  }

  return {
    filename: safeFilename,
    resolution: existedBefore ? "overwritten" : "created",
    size_bytes: options.buffer.length,
  };
}
