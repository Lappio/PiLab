import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  formatNumberedFilename,
  saveUploadedFile,
  UploadError,
} from "../src/core/upload.js";
import { createBackendServer } from "../src/server.js";

async function listen(server: http.Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function startTestBackend(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pilab-upload-"));
  const backend = createBackendServer({
    pilabHomeDir: path.join(root, "home"),
    workspaceRoot: root,
  });
  const base = await listen(backend.server);
  t.after(async () => {
    backend.server.close();
    await backend.shutdownAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, base };
}

test("raw binary upload: rejects duplicates and empty files, supports rename and atomic overwrite with CJK+space filename", async (t) => {
  const { root, base } = await startTestBackend(t);
  const sessionId = "upload_raw_1";
  const filename = "销售 样本.csv";
  const dir = path.join(root, sessionId);
  const filePath = path.join(dir, filename);

  const uploadRaw = (
    name: string,
    body: string | Buffer,
    conflict?: string,
  ) => {
    const params = new URLSearchParams({ filename: name });
    if (conflict !== undefined) params.set("conflict", conflict);
    return fetch(`${base}/api/sessions/${sessionId}/upload?${params.toString()}`, {
      method: "POST",
      body,
    });
  };

  // 1) Reject 0-byte upload for a non-existent file without creating anything on disk
  const emptyNew = await uploadRaw("空文件 样本.csv", Buffer.alloc(0));
  assert.equal(emptyNew.status, 400);
  const emptyNewBody = (await emptyNew.json()) as Record<string, unknown>;
  assert.equal(emptyNewBody.code, "EMPTY_FILE");
  assert.equal(emptyNewBody.filename, "空文件 样本.csv");
  assert.equal(fs.existsSync(path.join(dir, "空文件 样本.csv")), false);

  // 2) Brand-new upload succeeds with resolution="created"
  const createRes = await uploadRaw(filename, "col\nA\n");
  assert.equal(createRes.status, 200);
  const createBody = (await createRes.json()) as Record<string, unknown>;
  assert.equal(createBody.sessionId, sessionId);
  assert.equal(createBody.workspaceDir, dir);
  assert.equal(createBody.filename, filename);
  assert.equal(createBody.resolution, "created");
  assert.equal(createBody.size_bytes, 6);
  assert.equal(fs.readFileSync(filePath, "utf8"), "col\nA\n");

  // 3) Duplicate upload rejected by default (409 FILE_EXISTS) and original preserved
  const dupDefault = await uploadRaw(filename, "col\nB\n");
  assert.equal(dupDefault.status, 409);
  const dupDefaultBody = (await dupDefault.json()) as Record<string, unknown>;
  assert.equal(dupDefaultBody.code, "FILE_EXISTS");
  assert.equal(dupDefaultBody.filename, filename);
  assert.equal(dupDefaultBody.suggestedFilename, "销售 样本 (2).csv");
  assert.equal(fs.readFileSync(filePath, "utf8"), "col\nA\n");

  // 4) Duplicate upload rejected with explicit conflict=reject
  const dupReject = await uploadRaw(filename, "col\nB\n", "reject");
  assert.equal(dupReject.status, 409);
  assert.equal(((await dupReject.json()) as Record<string, unknown>).code, "FILE_EXISTS");
  assert.equal(fs.readFileSync(filePath, "utf8"), "col\nA\n");

  // 5) 0-byte upload ALWAYS rejected even with conflict=overwrite or conflict=rename, preserving original
  for (const policy of [undefined, "reject", "rename", "overwrite"]) {
    const emptyExisting = await uploadRaw(filename, Buffer.alloc(0), policy);
    assert.equal(emptyExisting.status, 400);
    const body = (await emptyExisting.json()) as Record<string, unknown>;
    assert.equal(body.code, "EMPTY_FILE");
    assert.equal(body.filename, filename);
    assert.equal(fs.readFileSync(filePath, "utf8"), "col\nA\n");
  }

  // 6) conflict=rename creates "销售 样本 (2).csv" while keeping original untouched
  const rename1 = await uploadRaw(filename, "col\nB\n", "rename");
  assert.equal(rename1.status, 200);
  const rename1Body = (await rename1.json()) as Record<string, unknown>;
  assert.equal(rename1Body.filename, "销售 样本 (2).csv");
  assert.equal(rename1Body.originalFilename, filename);
  assert.equal(rename1Body.resolution, "renamed");
  assert.equal(rename1Body.size_bytes, 6);
  assert.equal(fs.readFileSync(filePath, "utf8"), "col\nA\n");
  assert.equal(fs.readFileSync(path.join(dir, "销售 样本 (2).csv"), "utf8"), "col\nB\n");

  // 7) Next duplicate suggests "(3)" and conflict=rename saves "(3)"
  const dupAfterRename = await uploadRaw(filename, "col\nC\n");
  assert.equal(dupAfterRename.status, 409);
  assert.equal(
    ((await dupAfterRename.json()) as Record<string, unknown>).suggestedFilename,
    "销售 样本 (3).csv",
  );

  const rename2 = await uploadRaw(filename, "col\nC\n", "rename");
  assert.equal(rename2.status, 200);
  const rename2Body = (await rename2.json()) as Record<string, unknown>;
  assert.equal(rename2Body.filename, "销售 样本 (3).csv");
  assert.equal(rename2Body.originalFilename, filename);
  assert.equal(rename2Body.resolution, "renamed");
  assert.equal(fs.readFileSync(path.join(dir, "销售 样本 (3).csv"), "utf8"), "col\nC\n");

  // 8) conflict=overwrite replaces original atomically without disturbing renamed copies
  const overwriteRes = await uploadRaw(filename, "col\nOVERWRITTEN\n", "overwrite");
  assert.equal(overwriteRes.status, 200);
  const overwriteBody = (await overwriteRes.json()) as Record<string, unknown>;
  assert.equal(overwriteBody.filename, filename);
  assert.equal(overwriteBody.resolution, "overwritten");
  assert.equal(overwriteBody.size_bytes, Buffer.byteLength("col\nOVERWRITTEN\n"));
  assert.equal(fs.readFileSync(filePath, "utf8"), "col\nOVERWRITTEN\n");
  assert.equal(fs.readFileSync(path.join(dir, "销售 样本 (2).csv"), "utf8"), "col\nB\n");
  assert.equal(fs.readFileSync(path.join(dir, "销售 样本 (3).csv"), "utf8"), "col\nC\n");

  // 9) Dotless filename numbering
  const dotless1 = await uploadRaw("data", "first");
  assert.equal(dotless1.status, 200);
  const dotlessDup = await uploadRaw("data", "second");
  assert.equal(dotlessDup.status, 409);
  assert.equal(
    ((await dotlessDup.json()) as Record<string, unknown>).suggestedFilename,
    "data (2)",
  );
  const dotlessRename = await uploadRaw("data", "second", "rename");
  assert.equal(dotlessRename.status, 200);
  assert.equal(
    ((await dotlessRename.json()) as Record<string, unknown>).filename,
    "data (2)",
  );
  assert.equal(fs.readFileSync(path.join(dir, "data"), "utf8"), "first");
  assert.equal(fs.readFileSync(path.join(dir, "data (2)"), "utf8"), "second");

  // No temp files left behind
  const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith(".pilab-upload-"));
  assert.deepEqual(leftovers, []);
});

test("JSON upload: supports conflict policies, base64/text, rejects empty and invalid policies", async (t) => {
  const { root, base } = await startTestBackend(t);
  const sessionId = "upload_json_1";
  const filename = "销售 样本.csv";
  const customDir = path.join(root, "custom-ws");
  const filePath = path.join(customDir, filename);

  const uploadJson = (payload: Record<string, unknown>, query = "") =>
    fetch(`${base}/api/sessions/${sessionId}/upload${query}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

  // Create via contentText
  const r1 = await uploadJson({
    filename,
    contentText: "id,val\n1,A\n",
    workspaceDir: customDir,
  });
  assert.equal(r1.status, 200);
  const b1 = (await r1.json()) as Record<string, unknown>;
  assert.equal(b1.filename, filename);
  assert.equal(b1.workspaceDir, customDir);
  assert.equal(b1.resolution, "created");
  assert.equal(fs.readFileSync(filePath, "utf8"), "id,val\n1,A\n");

  // Duplicate rejected with 409
  const r2 = await uploadJson({
    filename,
    contentText: "id,val\n2,B\n",
    workspaceDir: customDir,
  });
  assert.equal(r2.status, 409);
  const b2 = (await r2.json()) as Record<string, unknown>;
  assert.equal(b2.code, "FILE_EXISTS");
  assert.equal(b2.suggestedFilename, "销售 样本 (2).csv");
  assert.equal(fs.readFileSync(filePath, "utf8"), "id,val\n1,A\n");

  // Empty JSON uploads rejected even with conflict="overwrite"
  for (const payload of [
    { filename, contentText: "", conflict: "overwrite", workspaceDir: customDir },
    { filename, contentBase64: "", conflict: "overwrite", workspaceDir: customDir },
    { filename, conflict: "rename", workspaceDir: customDir },
  ]) {
    const emptyRes = await uploadJson(payload);
    assert.equal(emptyRes.status, 400);
    const body = (await emptyRes.json()) as Record<string, unknown>;
    assert.equal(body.code, "EMPTY_FILE");
    assert.equal(body.filename, filename);
    assert.equal(fs.readFileSync(filePath, "utf8"), "id,val\n1,A\n");
  }

  // Rename via JSON body with base64 content
  const b64Payload = Buffer.from("id,val\n2,B\n", "utf8").toString("base64");
  const r3 = await uploadJson({
    filename,
    contentBase64: b64Payload,
    conflict: "rename",
    workspaceDir: customDir,
  });
  assert.equal(r3.status, 200);
  const b3 = (await r3.json()) as Record<string, unknown>;
  assert.equal(b3.filename, "销售 样本 (2).csv");
  assert.equal(b3.originalFilename, filename);
  assert.equal(b3.resolution, "renamed");
  assert.equal(fs.readFileSync(path.join(customDir, "销售 样本 (2).csv"), "utf8"), "id,val\n2,B\n");

  // Query param conflict=rename fallback works when body omits conflict
  const r3b = await uploadJson(
    { filename, contentText: "id,val\n3,C\n", workspaceDir: customDir },
    "?conflict=rename",
  );
  assert.equal(r3b.status, 200);
  assert.equal(
    ((await r3b.json()) as Record<string, unknown>).filename,
    "销售 样本 (3).csv",
  );

  // Overwrite via JSON body
  const r4 = await uploadJson({
    filename,
    contentText: "id,val\n9,NEW\n",
    conflict: "overwrite",
    workspaceDir: customDir,
  });
  assert.equal(r4.status, 200);
  const b4 = (await r4.json()) as Record<string, unknown>;
  assert.equal(b4.resolution, "overwritten");
  assert.equal(fs.readFileSync(filePath, "utf8"), "id,val\n9,NEW\n");

  // Invalid conflict policies (body and query)
  const badBody = await uploadJson({
    filename,
    contentText: "x",
    conflict: "merge",
    workspaceDir: customDir,
  });
  assert.equal(badBody.status, 400);
  assert.equal(
    ((await badBody.json()) as Record<string, unknown>).code,
    "INVALID_CONFLICT_POLICY",
  );

  const badQuery = await fetch(
    `${base}/api/sessions/${sessionId}/upload?filename=ok.csv&conflict=invalid`,
    { method: "POST", body: "x" },
  );
  assert.equal(badQuery.status, 400);
  assert.equal(
    ((await badQuery.json()) as Record<string, unknown>).code,
    "INVALID_CONFLICT_POLICY",
  );

  const emptyQueryConflict = await fetch(
    `${base}/api/sessions/${sessionId}/upload?filename=ok.csv&conflict=`,
    { method: "POST", body: "x" },
  );
  assert.equal(emptyQueryConflict.status, 400);
  assert.equal(
    ((await emptyQueryConflict.json()) as Record<string, unknown>).code,
    "INVALID_CONFLICT_POLICY",
  );
});

test("filename validation rejects empty, dot, dotdot, traversal, and control chars while keeping CJK/spaces", async (t) => {
  const { root, base } = await startTestBackend(t);
  const sessionId = "upload_validation";

  // Missing query filename
  const missingRaw = await fetch(`${base}/api/sessions/${sessionId}/upload`, {
    method: "POST",
    body: "abc",
  });
  assert.equal(missingRaw.status, 400);
  assert.equal(((await missingRaw.json()) as Record<string, unknown>).code, "INVALID_FILENAME");

  // Missing JSON filename
  const missingJson = await fetch(`${base}/api/sessions/${sessionId}/upload`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contentText: "abc" }),
  });
  assert.equal(missingJson.status, 400);
  assert.equal(((await missingJson.json()) as Record<string, unknown>).code, "INVALID_FILENAME");

  const unsafeNames = [
    "",
    "   ",
    ".",
    "..",
    " . ",
    " .. ",
    "../escape.csv",
    "..\\escape.csv",
    "sub/nested.csv",
    "sub\\nested.csv",
    "/etc/passwd",
    "bad\0null.csv",
    "bad\nline.csv",
  ];

  for (const unsafe of unsafeNames) {
    const rawRes = await fetch(
      `${base}/api/sessions/${sessionId}/upload?filename=${encodeURIComponent(unsafe)}`,
      { method: "POST", body: "payload" },
    );
    assert.equal(rawRes.status, 400, `raw filename ${JSON.stringify(unsafe)} should be 400`);
    assert.equal(((await rawRes.json()) as Record<string, unknown>).code, "INVALID_FILENAME");

    const jsonRes = await fetch(`${base}/api/sessions/${sessionId}/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filename: unsafe, contentText: "payload" }),
    });
    assert.equal(jsonRes.status, 400, `json filename ${JSON.stringify(unsafe)} should be 400`);
    assert.equal(((await jsonRes.json()) as Record<string, unknown>).code, "INVALID_FILENAME");
  }

  assert.equal(fs.existsSync(path.join(root, "escape.csv")), false);
  assert.equal(fs.existsSync(path.join(root, sessionId)), false);
});

test("atomic overwrite preserves original file and cleans up temp file on write or rename failure", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pilab-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const filename = "销售 样本.csv";
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, "original-content", "utf8");

  // Failure during temp write
  assert.throws(() => {
    saveUploadedFile({
      workspaceDir: dir,
      filename,
      buffer: Buffer.from("new-content"),
      conflict: "overwrite",
      _writeTemp(tmpPath) {
        fs.writeFileSync(tmpPath, "partial", { flag: "wx" });
        throw new Error("Simulated ENOSPC during write");
      },
    });
  }, /Simulated ENOSPC/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "original-content");
  assert.deepEqual(fs.readdirSync(dir), [filename]);

  // Failure during rename
  assert.throws(() => {
    saveUploadedFile({
      workspaceDir: dir,
      filename,
      buffer: Buffer.from("new-content"),
      conflict: "overwrite",
      _renameTemp() {
        throw new Error("Simulated EIO during rename");
      },
    });
  }, /Simulated EIO/);
  assert.equal(fs.readFileSync(filePath, "utf8"), "original-content");
  assert.deepEqual(fs.readdirSync(dir), [filename]);

  // Directory collision
  fs.mkdirSync(path.join(dir, "reports"));
  assert.throws(
    () =>
      saveUploadedFile({
        workspaceDir: dir,
        filename: "reports",
        buffer: Buffer.from("data"),
        conflict: "overwrite",
      }),
    (err: unknown) => err instanceof UploadError && err.code === "TARGET_IS_DIRECTORY" && err.statusCode === 409,
  );
  assert.equal(fs.statSync(path.join(dir, "reports")).isDirectory(), true);
});

test("concurrent uploads: reject allows only one winner; rename allocates distinct unique filenames", async (t) => {
  const { root, base } = await startTestBackend(t);
  const sessionId = "upload_race";
  const filename = "销售 样本.csv";
  const dir = path.join(root, sessionId);

  // 1) 6 concurrent uploads of the same new file with default reject policy -> exactly 1 created, 5 rejected (409)
  const rejectResults = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      fetch(`${base}/api/sessions/${sessionId}/upload?filename=${encodeURIComponent(filename)}`, {
        method: "POST",
        body: `winner-${i}`,
      }).then(async (res) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> })),
    ),
  );
  const created = rejectResults.filter((r) => r.status === 200);
  const conflicts = rejectResults.filter((r) => r.status === 409);
  assert.equal(created.length, 1);
  assert.equal(conflicts.length, 5);
  assert.equal(created[0].body.resolution, "created");
  for (const c of conflicts) {
    assert.equal(c.body.code, "FILE_EXISTS");
  }

  // 2) 5 concurrent uploads with conflict=rename -> all 5 succeed with unique filenames (2)..(6)
  const renameResults = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      fetch(
        `${base}/api/sessions/${sessionId}/upload?filename=${encodeURIComponent(filename)}&conflict=rename`,
        {
          method: "POST",
          body: `copy-${i}`,
        },
      ).then(async (res) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> })),
    ),
  );
  assert.ok(renameResults.every((r) => r.status === 200));
  assert.ok(renameResults.every((r) => r.body.resolution === "renamed"));
  const allocated = renameResults.map((r) => String(r.body.filename)).sort();
  assert.deepEqual(allocated, [
    "销售 样本 (2).csv",
    "销售 样本 (3).csv",
    "销售 样本 (4).csv",
    "销售 样本 (5).csv",
    "销售 样本 (6).csv",
  ]);
  const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith(".pilab-upload-"));
  assert.deepEqual(leftovers, []);
});

test("formatNumberedFilename handles CJK, spaces, dotfiles, and dotless names", () => {
  assert.equal(formatNumberedFilename("销售 样本.csv", 2), "销售 样本 (2).csv");
  assert.equal(formatNumberedFilename("data", 2), "data (2)");
  assert.equal(formatNumberedFilename(".env", 2), ".env (2)");
  assert.equal(formatNumberedFilename(".config.json", 3), ".config (3).json");
  assert.equal(formatNumberedFilename("a.b.csv", 4), "a.b (4).csv");
  assert.equal(formatNumberedFilename("trailing.", 2), "trailing. (2)");
});
