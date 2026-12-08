import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../src/config.js";
import {
  APPROVE_TOKEN_INDEX,
  folderFromToken,
  folderToken,
  legacyFolderToken,
  revokeFolderToken,
} from "../src/signoff-store.js";

async function withTempMemoRoot(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sm-token-"));
  const prev = config.siteMemoRoot;
  config.siteMemoRoot = root;
  try {
    await fn(root);
  } finally {
    config.siteMemoRoot = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function makeDraft(subject = "Token Test") {
  const folder = `SM-01 ${subject} (Draft)`;
  fs.mkdirSync(path.join(config.siteMemoRoot, folder));
  fs.writeFileSync(
    path.join(config.siteMemoRoot, folder, "Site_Memo.doc"),
    "<html></html>"
  );
  return folder;
}

test("folderToken is random, stable per folder, and not legacy base64url", async () => {
  await withTempMemoRoot(() => {
    const folder = makeDraft();
    const a = folderToken(folder);
    const b = folderToken(folder);
    assert.equal(a, b);
    assert.match(a, /^[A-Za-z0-9_-]{16,}$/);
    assert.notEqual(a, legacyFolderToken(folder));
    assert.equal(folderFromToken(a), folder);

    const indexPath = path.join(config.siteMemoRoot, APPROVE_TOKEN_INDEX);
    assert.ok(fs.existsSync(indexPath));
    const idx = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    assert.equal(idx.byFolder[folder], a);
    assert.equal(idx.byToken[a], folder);
  });
});

test("opaque tokens from two drafts are distinct and unpredictable from the name", async () => {
  await withTempMemoRoot(() => {
    const f1 = makeDraft("Alpha");
    const f2 = makeDraft("Beta");
    const t1 = folderToken(f1);
    const t2 = folderToken(f2);
    assert.notEqual(t1, t2);
    assert.notEqual(t1, legacyFolderToken(f1));
    assert.notEqual(t2, legacyFolderToken(f2));
    // Guessing base64url(folder) must not equal the live opaque token.
    assert.equal(folderFromToken(legacyFolderToken(f1)), f1);
  });
});

test("revokeFolderToken drops mapping; legacy still works until folder is gone", async () => {
  await withTempMemoRoot(() => {
    const folder = makeDraft("Revoke");
    const tok = folderToken(folder);
    const legacy = legacyFolderToken(folder);
    revokeFolderToken(folder, tok);
    assert.equal(folderFromToken(tok), null);
    assert.equal(folderFromToken(legacy), folder);
  });
});
