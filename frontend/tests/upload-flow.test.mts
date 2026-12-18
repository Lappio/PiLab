import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
  PendingAttachment,
  UploadFileFn,
} from "../src/lib/pending-uploads";

type ResolveHook = (
  specifier: string,
  context: { parentURL?: string },
  nextResolve: (specifier: string, context: { parentURL?: string }) => unknown
) => unknown;

// Allow Node's native TypeScript runner to resolve extensionless relative imports
// inside frontend/src/lib/*.ts (e.g. `import ... from "./api"`).
const moduleWithHooks = module as unknown as {
  registerHooks?: (hooks: { resolve: ResolveHook }) => void;
};

moduleWithHooks.registerHooks?.({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith("file:")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const candidate = path.resolve(parentDir, `${specifier}.ts`);
        if (fs.existsSync(candidate)) {
          return {
            url: pathToFileURL(candidate).href,
            shortCircuit: true,
          };
        }
      }
      throw err;
    }
  },
});

const apiMod = await import("../src/lib/api");
const uploadsMod = await import("../src/lib/pending-uploads");

const { UploadFileError, uploadSessionFile } = apiMod;
const {
  EMPTY_FILE_ERROR_MESSAGE,
  buildSendMessagePayload,
  createPendingAttachment,
  createPendingAttachments,
  hasBlockingPendingAttachments,
  isAttachmentUploadedForSession,
  isRetryableAttachmentError,
  uploadPendingAttachmentsForSend,
  uploadSinglePendingAttachment,
} = uploadsMod;

function makeFile(name: string, content: string): File {
  return new File([content], name, { type: "text/csv" });
}

describe("frontend package version", () => {
  it("is bumped to 0.2.2", () => {
    const pkgPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../package.json"
    );
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      version: string;
    };
    assert.equal(pkg.version, "0.2.2");
  });
});

describe("uploadSessionFile API helper", () => {
  it("passes filename, workspaceDir, and conflict query params and parses 200 response", async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = "";
    globalThis.fetch = (async (input: string | URL | Request) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          filename: "销售 样本 (1).csv",
          originalFilename: "销售 样本.csv",
          resolution: "renamed",
          size_bytes: 12,
          workspaceDir: "/tmp/ws",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    try {
      const file = makeFile("销售 样本.csv", "col\n1\n");
      const res = await uploadSessionFile("sess_1", file, {
        workspaceDir: "/tmp/ws",
        conflict: "rename",
      });
      const parsedUrl = new URL(capturedUrl);
      assert.equal(parsedUrl.pathname, "/api/sessions/sess_1/upload");
      assert.equal(parsedUrl.searchParams.get("filename"), "销售 样本.csv");
      assert.equal(parsedUrl.searchParams.get("workspaceDir"), "/tmp/ws");
      assert.equal(parsedUrl.searchParams.get("conflict"), "rename");
      assert.equal(res.filename, "销售 样本 (1).csv");
      assert.equal(res.resolution, "renamed");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("throws structured UploadFileError on 409 FILE_EXISTS", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: "File already exists",
          code: "FILE_EXISTS",
          filename: "销售 样本.csv",
          suggestedFilename: "销售 样本 (1).csv",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    try {
      await assert.rejects(
        () => uploadSessionFile("sess_1", makeFile("销售 样本.csv", "a,b\n1,2\n")),
        (err: unknown) => {
          assert.ok(err instanceof UploadFileError);
          assert.equal(err.status, 409);
          assert.equal(err.code, "FILE_EXISTS");
          assert.equal(err.filename, "销售 样本.csv");
          assert.equal(err.suggestedFilename, "销售 样本 (1).csv");
          return true;
        }
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("throws structured UploadFileError on 400 EMPTY_FILE", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: "Uploaded file is empty",
          code: "EMPTY_FILE",
          filename: "empty.csv",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    try {
      await assert.rejects(
        () => uploadSessionFile("sess_1", makeFile("empty.csv", "x")),
        (err: unknown) => {
          assert.ok(err instanceof UploadFileError);
          assert.equal(err.status, 400);
          assert.equal(err.code, "EMPTY_FILE");
          assert.equal(err.filename, "empty.csv");
          return true;
        }
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("pending upload orchestration (Bug 1 & Bug 2)", () => {
  it("1) upload failure preserves draft & attachments, marks error, never calls streamSessionChat", async () => {
    let draft = "请帮我分析这份销售数据";
    let pending: PendingAttachment[] = createPendingAttachments([
      makeFile("sales.csv", "a,b\n1,2\n"),
    ]);
    let chatCalls = 0;

    const update = (
      id: string,
      updater: (prev: PendingAttachment) => PendingAttachment
    ) => {
      pending = pending.map((item) => (item.id === id ? updater(item) : item));
    };

    const failingUploader: UploadFileFn = async () => {
      throw new UploadFileError({
        status: 500,
        message: "Disk full",
        filename: "sales.csv",
      });
    };

    const res = await uploadPendingAttachmentsForSend({
      items: pending,
      sessionId: "sess_err",
      uploader: failingUploader,
      onUpdate: update,
    });

    if (res.ok) {
      draft = "";
      pending = [];
      chatCalls += 1;
    }

    assert.equal(res.ok, false);
    assert.deepEqual(res.uploadedNames, []);
    assert.equal(chatCalls, 0);
    assert.equal(draft, "请帮我分析这份销售数据");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].status, "error");
    assert.equal(pending[0].errorMessage, "Disk full");
    assert.equal(isRetryableAttachmentError(pending[0]), true);
  });

  it("2) partial failure (A succeeds, B fails): per-file retry only uploads B, then send uses both filenames without re-uploading", async () => {
    let draft = "对比两份数据";
    let pending: PendingAttachment[] = createPendingAttachments([
      makeFile("A.csv", "k,v\n1,10\n"),
      makeFile("B.csv", "k,v\n2,20\n"),
    ]);
    const uploadCalls: Array<{ name: string; conflict?: string }> = [];
    let failB = true;

    const update = (
      id: string,
      updater: (prev: PendingAttachment) => PendingAttachment
    ) => {
      pending = pending.map((item) => (item.id === id ? updater(item) : item));
    };

    const uploader: UploadFileFn = async (_sid, file, options) => {
      uploadCalls.push({ name: file.name, conflict: options?.conflict });
      if (file.name === "B.csv" && failB) {
        throw new Error("Network timeout");
      }
      return {
        filename: file.name,
        resolution: "created",
        size_bytes: file.size,
        workspaceDir: "/tmp/ws",
      };
    };

    // First send attempt: A succeeds, B fails -> send aborted, draft preserved
    const firstSend = await uploadPendingAttachmentsForSend({
      items: pending,
      sessionId: "sess_partial",
      uploader,
      onUpdate: update,
    });

    assert.equal(firstSend.ok, false);
    assert.equal(draft, "对比两份数据");
    assert.equal(pending[0].status, "uploaded");
    assert.equal(pending[0].uploadedFilename, "A.csv");
    assert.equal(pending[1].status, "error");
    assert.match(pending[1].errorMessage ?? "", /Network timeout/);
    assert.equal(uploadCalls.length, 2);

    // Retry ONLY file B
    failB = false;
    const retryRes = await uploadSinglePendingAttachment({
      item: pending[1],
      sessionId: "sess_partial",
      uploader,
      onUpdate: update,
    });

    assert.equal(retryRes.ok, true);
    assert.equal(pending[1].status, "uploaded");
    assert.equal(pending[1].uploadedFilename, "B.csv");
    assert.equal(draft, "对比两份数据");
    // Only B was retried; A was NOT re-uploaded
    assert.deepEqual(
      uploadCalls.map((c) => c.name),
      ["A.csv", "B.csv", "B.csv"]
    );

    // Second send: both already uploaded for sess_partial -> zero new upload requests
    const secondSend = await uploadPendingAttachmentsForSend({
      items: pending,
      sessionId: "sess_partial",
      uploader,
      onUpdate: update,
    });

    assert.equal(secondSend.ok, true);
    assert.deepEqual(secondSend.uploadedNames, ["A.csv", "B.csv"]);
    assert.equal(uploadCalls.length, 3);

    const payload = buildSendMessagePayload(draft, secondSend.uploadedNames);
    assert.deepEqual(payload.attachments, ["A.csv", "B.csv"]);
    assert.match(payload.finalPrompt, /A\.csv, B\.csv/);
    assert.match(payload.finalPrompt, /对比两份数据/);
    draft = "";
    assert.equal(draft, "");
  });

  it("3) duplicate 409 FILE_EXISTS: blocks send, supports rename (另存) with server filename and overwrite (确认覆盖)", async () => {
    const draft = "分析重复上传文件";
    let pending: PendingAttachment[] = createPendingAttachments([
      makeFile("销售 样本.csv", "col\nB\n"),
    ]);
    const uploadCalls: Array<{ name: string; conflict?: string }> = [];

    const update = (
      id: string,
      updater: (prev: PendingAttachment) => PendingAttachment
    ) => {
      pending = pending.map((item) => (item.id === id ? updater(item) : item));
    };

    const uploader: UploadFileFn = async (_sid, file, options) => {
      uploadCalls.push({ name: file.name, conflict: options?.conflict });
      if (!options?.conflict || options.conflict === "reject") {
        throw new UploadFileError({
          status: 409,
          code: "FILE_EXISTS",
          filename: file.name,
          suggestedFilename: "销售 样本 (1).csv",
          message: "File already exists",
        });
      }
      if (options.conflict === "rename") {
        return {
          filename: "销售 样本 (1).csv",
          originalFilename: file.name,
          resolution: "renamed",
          size_bytes: file.size,
          workspaceDir: "/tmp/ws",
        };
      }
      return {
        filename: file.name,
        resolution: "overwritten",
        size_bytes: file.size,
        workspaceDir: "/tmp/ws",
      };
    };

    // Initial send hits 409 FILE_EXISTS
    const firstAttempt = await uploadPendingAttachmentsForSend({
      items: pending,
      sessionId: "sess_dup",
      uploader,
      onUpdate: update,
    });

    assert.equal(firstAttempt.ok, false);
    assert.equal(pending[0].status, "conflict");
    assert.equal(pending[0].errorCode, "FILE_EXISTS");
    assert.equal(pending[0].suggestedFilename, "销售 样本 (1).csv");
    assert.equal(hasBlockingPendingAttachments(pending), true);
    assert.equal(draft, "分析重复上传文件");

    // Attempting send again while conflict is unresolved must NOT call uploader or succeed
    const blockedAttempt = await uploadPendingAttachmentsForSend({
      items: pending,
      sessionId: "sess_dup",
      uploader,
      onUpdate: update,
    });
    assert.equal(blockedAttempt.ok, false);
    assert.equal(uploadCalls.length, 1);

    // Choose 「另存为新文件」 (conflict: "rename")
    const renameRes = await uploadSinglePendingAttachment({
      item: pending[0],
      sessionId: "sess_dup",
      conflict: "rename",
      uploader,
      onUpdate: update,
    });
    assert.equal(renameRes.ok, true);
    assert.equal(pending[0].status, "uploaded");
    assert.equal(pending[0].uploadedFilename, "销售 样本 (1).csv");
    assert.equal(pending[0].resolution, "renamed");
    assert.equal(hasBlockingPendingAttachments(pending), false);

    // Now send uses the server-returned renamed filename without re-uploading
    const sendAfterRename = await uploadPendingAttachmentsForSend({
      items: pending,
      sessionId: "sess_dup",
      uploader,
      onUpdate: update,
    });
    assert.equal(sendAfterRename.ok, true);
    assert.deepEqual(sendAfterRename.uploadedNames, ["销售 样本 (1).csv"]);
    assert.equal(uploadCalls.length, 2);
    assert.equal(uploadCalls[1].conflict, "rename");

    // Also verify 「确认覆盖」 (conflict: "overwrite") path
    let overwritePending = createPendingAttachments([
      makeFile("销售 样本.csv", "col\nC\n"),
    ]);
    const updateOverwrite = (
      id: string,
      updater: (prev: PendingAttachment) => PendingAttachment
    ) => {
      overwritePending = overwritePending.map((item) =>
        item.id === id ? updater(item) : item
      );
    };
    await uploadPendingAttachmentsForSend({
      items: overwritePending,
      sessionId: "sess_dup",
      uploader,
      onUpdate: updateOverwrite,
    });
    assert.equal(overwritePending[0].status, "conflict");

    const overwriteRes = await uploadSinglePendingAttachment({
      item: overwritePending[0],
      sessionId: "sess_dup",
      conflict: "overwrite",
      uploader,
      onUpdate: updateOverwrite,
    });
    assert.equal(overwriteRes.ok, true);
    assert.equal(overwritePending[0].status, "uploaded");
    assert.equal(overwritePending[0].uploadedFilename, "销售 样本.csv");
    assert.equal(overwritePending[0].resolution, "overwritten");
  });

  it("4) empty 0-byte file and server EMPTY_FILE are blocked with clear message and never sent", async () => {
    const pending = createPendingAttachments([
      makeFile("销售 样本.csv", ""),
      makeFile("valid.csv", "a,b\n1,2\n"),
    ]);

    assert.equal(pending[0].status, "error");
    assert.equal(pending[0].errorCode, "EMPTY_FILE");
    assert.equal(pending[0].errorMessage, EMPTY_FILE_ERROR_MESSAGE);
    assert.equal(isRetryableAttachmentError(pending[0]), false);
    assert.equal(pending[1].status, "pending");
    assert.equal(hasBlockingPendingAttachments(pending), true);

    const uploadedFiles: string[] = [];
    let state = [...pending];
    const res = await uploadPendingAttachmentsForSend({
      items: state,
      sessionId: "sess_empty",
      uploader: async (_sid, file) => {
        uploadedFiles.push(file.name);
        return {
          filename: file.name,
          resolution: "created",
          size_bytes: file.size,
          workspaceDir: "/tmp/ws",
        };
      },
      onUpdate: (id, updater) => {
        state = state.map((item) => (item.id === id ? updater(item) : item));
      },
    });

    assert.equal(res.ok, false);
    assert.ok(!uploadedFiles.includes("销售 样本.csv"));
    assert.equal(state[0].status, "error");
    assert.equal(state[0].errorCode, "EMPTY_FILE");

    // Also verify server-returned EMPTY_FILE error classification
    let serverEmpty = [createPendingAttachment(makeFile("remote_empty.csv", "x"))];
    const serverRes = await uploadSinglePendingAttachment({
      item: serverEmpty[0],
      sessionId: "sess_empty",
      uploader: async () => {
        throw new UploadFileError({
          status: 400,
          code: "EMPTY_FILE",
          filename: "remote_empty.csv",
          message: "Empty file",
        });
      },
      onUpdate: (id, updater) => {
        serverEmpty = serverEmpty.map((item) =>
          item.id === id ? updater(item) : item
        );
      },
    });
    assert.equal(serverRes.ok, false);
    assert.equal(serverEmpty[0].status, "error");
    assert.equal(serverEmpty[0].errorCode, "EMPTY_FILE");
    assert.equal(serverEmpty[0].errorMessage, EMPTY_FILE_ERROR_MESSAGE);
    assert.equal(isRetryableAttachmentError(serverEmpty[0]), false);
  });

  it("5) respects session boundary for already-uploaded files and cleans up status on abort", async () => {
    let items = createPendingAttachments([makeFile("data.csv", "x\n1\n")]);
    const update = (
      id: string,
      updater: (prev: PendingAttachment) => PendingAttachment
    ) => {
      items = items.map((item) => (item.id === id ? updater(item) : item));
    };

    const ac = new AbortController();
    const abortRes = await uploadSinglePendingAttachment({
      item: items[0],
      sessionId: "sess_a",
      signal: ac.signal,
      uploader: async (_sid, _file, options) => {
        ac.abort();
        if (options?.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        return {
          filename: "data.csv",
          size_bytes: 4,
          workspaceDir: "/tmp/ws",
        };
      },
      onUpdate: update,
    });

    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.aborted, true);
    assert.equal(items[0].status, "pending");

    // Upload to sess_a succeeds
    await uploadSinglePendingAttachment({
      item: items[0],
      sessionId: "sess_a",
      uploader: async () => ({
        filename: "data.csv",
        resolution: "created",
        size_bytes: 4,
        workspaceDir: "/tmp/ws",
      }),
      onUpdate: update,
    });
    assert.equal(isAttachmentUploadedForSession(items[0], "sess_a"), true);
    assert.equal(isAttachmentUploadedForSession(items[0], "sess_b"), false);

    // Non-FILE_EXISTS 409 (e.g. TARGET_IS_DIRECTORY) should be classified as error, not duplicate conflict
    let dirCollision = createPendingAttachments([makeFile("reports", "x")]);
    const dirRes = await uploadSinglePendingAttachment({
      item: dirCollision[0],
      sessionId: "sess_a",
      uploader: async () => {
        throw new UploadFileError({
          status: 409,
          code: "TARGET_IS_DIRECTORY",
          filename: "reports",
          message: "Target path is a directory",
        });
      },
      onUpdate: (id, updater) => {
        dirCollision = dirCollision.map((item) =>
          item.id === id ? updater(item) : item
        );
      },
    });
    assert.equal(dirRes.ok, false);
    assert.equal(dirCollision[0].status, "error");
    assert.equal(dirCollision[0].errorCode, "TARGET_IS_DIRECTORY");
  });

  it("6) ignores stale conflictPolicy (e.g. overwrite) from another session", async () => {
    let items = createPendingAttachments([makeFile("销售 样本.csv", "col\n1\n")]);
    const update = (
      id: string,
      updater: (prev: PendingAttachment) => PendingAttachment
    ) => {
      items = items.map((item) => (item.id === id ? updater(item) : item));
    };

    // Resolve in sess_a with explicit overwrite
    const sessARes = await uploadSinglePendingAttachment({
      item: items[0],
      sessionId: "sess_a",
      conflict: "overwrite",
      uploader: async (_sid, file) => ({
        filename: file.name,
        resolution: "overwritten",
        size_bytes: file.size,
        workspaceDir: "/tmp/ws-a",
      }),
      onUpdate: update,
    });
    assert.equal(sessARes.ok, true);
    assert.equal(items[0].uploadedSessionId, "sess_a");
    assert.equal(items[0].conflictPolicy, "overwrite");

    // Re-uploading the same attachment into sess_b must NOT inherit conflict: "overwrite"
    const seenConflicts: Array<string | undefined> = [];
    const sessBRes = await uploadPendingAttachmentsForSend({
      items,
      sessionId: "sess_b",
      uploader: async (_sid, file, options) => {
        seenConflicts.push(options?.conflict);
        throw new UploadFileError({
          status: 409,
          code: "FILE_EXISTS",
          filename: file.name,
          suggestedFilename: "销售 样本 (1).csv",
          message: "File already exists",
        });
      },
      onUpdate: update,
    });

    assert.equal(sessBRes.ok, false);
    assert.deepEqual(seenConflicts, [undefined]);
    assert.equal(items[0].status, "conflict");
    assert.equal(items[0].conflictPolicy, undefined);
    assert.equal(items[0].uploadedSessionId, undefined);
    assert.equal(items[0].uploadedFilename, undefined);
  });
});
