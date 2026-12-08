import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../src/config.js";
import { createDraftMemo } from "../src/create-draft.js";
import { COOKIE_NAME, sessionTokenForPassword } from "../src/draft-ui-auth.js";
import { createApp } from "../src/server.js";
import {
  folderFromToken,
  folderToken,
  listDrafts,
  markDraftSubmitted,
  readApproval,
  resolveDraftFolder,
  toSubmittedFolderName,
  writeApproval,
} from "../src/signoff-store.js";

async function withTempMemoRoot(fn) {
  const prevPhoto = config.photoBackupRoot;
  const prevMemo = config.siteMemoRoot;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-submitted-"));
  config.photoBackupRoot = path.join(config.root, "mock", "Group_photo_backup");
  config.siteMemoRoot = path.join(tmp, "memos");
  fs.mkdirSync(config.siteMemoRoot, { recursive: true });
  try {
    return await fn(tmp);
  } finally {
    config.photoBackupRoot = prevPhoto;
    config.siteMemoRoot = prevMemo;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function makeDraft(extra = {}) {
  return createDraftMemo({
    subject: "Submitted rename chilled water notice",
    short_subject: "submitted rename",
    body_intro: "Refer to site inspection, please note the following.",
    body_items: ["Temporary storage at L1"],
    photo_blocks: [
      {
        images: ["site-memo/2026-11-18/IMG_chiller_plant.jpg"],
        caption: "Photo of 14/F Chiller Plant",
      },
    ],
    from_name: "Mr. Yin Chan",
    date: "07/12/2026",
    ...extra,
  });
}

async function withServer(opts, fn) {
  const { app } = createApp({
    password: "",
    approvePassword: "",
    approveOtp: false,
    creatorEmailDelivery: false,
    ...opts,
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("createDraft still writes (Draft) only — never (Submitted)", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    assert.match(made.folder_name, /\(Draft\)$/);
    assert.equal(made.status, "Draft");
    assert.ok(fs.existsSync(made.folder_path));
    assert.ok(!/\(Submitted\)/i.test(made.folder_name));
  });
});

test("toSubmittedFolderName maps Draft→Submitted and refuses Submitted", () => {
  assert.equal(
    toSubmittedFolderName("SM-99 submitted rename (Draft)"),
    "SM-99 submitted rename (Submitted)"
  );
  assert.throws(
    () => toSubmittedFolderName("SM-99 submitted rename (Submitted)"),
    (err) => err.code === "ALREADY_SUBMITTED" && err.status === 409
  );
  assert.throws(
    () => toSubmittedFolderName("not a memo folder"),
    (err) => err.code === "BAD_FOLDER"
  );
});

test("markDraftSubmitted renames folder, updates sidecar paths, breaks old token", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const oldToken = folderToken(made.folder_name);
    assert.equal(folderFromToken(oldToken), made.folder_name);

    const pdfPath = made.file_path.replace(/\.doc$/i, "_signed.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.4 fake\n");
    writeApproval(made.file_path, {
      version: 1,
      status: "approved",
      approvedBy: "KS Ho",
      approvedByTitle: "Senior Technical Manager",
      approvedAt: new Date().toISOString(),
      signedDate: "07/12/2026",
      docFile: made.file_name,
      docSha256: "abc",
      pdfFile: path.basename(pdfPath),
      pdfPath,
    });

    const result = markDraftSubmitted(made.folder_name);
    assert.equal(result.status, "Submitted");
    assert.equal(result.previous_folder_name, made.folder_name);
    assert.equal(result.previous_token, oldToken);
    assert.match(result.folder_name, /\(Submitted\)$/);
    assert.ok(fs.existsSync(result.folder_path));
    assert.ok(!fs.existsSync(made.folder_path));
    assert.match(result.token_note, /no longer resolve/i);

    const newDoc = path.join(result.folder_path, made.file_name);
    const record = readApproval(newDoc);
    assert.ok(record);
    assert.equal(record.pdfPath, path.join(result.folder_path, record.pdfFile));
    assert.ok(fs.existsSync(record.pdfPath));

    // Opaque token revoked + Draft folder gone → link no longer resolves.
    assert.equal(folderFromToken(oldToken), null);
    assert.throws(
      () => resolveDraftFolder(oldToken),
      (err) => err.code === "NOT_FOUND" || err.code === "BAD_FOLDER"
    );
    assert.equal(listDrafts().length, 0);

    assert.throws(
      () => markDraftSubmitted(result.folder_name),
      (err) => err.code === "ALREADY_SUBMITTED" && err.status === 409
    );
  });
});

test("POST /api/drafts/:folder/mark-submitted renames and shows new folder name", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    await withServer({}, async (base) => {
      const res = await fetch(`${base}/api/drafts/${encodeURIComponent(tok)}/mark-submitted`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, "Submitted");
      assert.match(body.folder_name, /\(Submitted\)$/);
      assert.equal(body.previous_folder_name, made.folder_name);
      assert.ok(fs.existsSync(body.folder_path));
      assert.ok(!fs.existsSync(made.folder_path));

      const again = await fetch(
        `${base}/api/drafts/${encodeURIComponent(tok)}/mark-submitted`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }
      );
      assert.ok([400, 404].includes(again.status), `got ${again.status}`);
      const err = await again.json();
      assert.ok(err.code === "NOT_FOUND" || err.code === "BAD_FOLDER");
    });
  });
});

test("mark-submitted requires Draft UI auth when password is set", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    const password = "mark-submitted-secret";
    await withServer({ password }, async (base) => {
      const denied = await fetch(
        `${base}/api/drafts/${encodeURIComponent(tok)}/mark-submitted`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }
      );
      assert.equal(denied.status, 401);

      const cookie = `${COOKIE_NAME}=${encodeURIComponent(
        sessionTokenForPassword(password)
      )}`;
      const ok = await fetch(
        `${base}/api/drafts/${encodeURIComponent(tok)}/mark-submitted`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: cookie,
          },
          body: "{}",
        }
      );
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.match(body.folder_name, /\(Submitted\)$/);
    });
  });
});
