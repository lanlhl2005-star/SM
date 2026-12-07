import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../src/config.js";
import { createDraftMemo, readDraftInput } from "../src/create-draft.js";
import {
  loadDraftForEdit,
  memoNumberFromDraft,
  updateDraftMemo,
} from "../src/draft-edit.js";
import { parseSiteMemoHtml, readDocHtml, splitBodyParagraphs } from "../src/memo-parse.js";
import { createApp } from "../src/server.js";
import { deps, draftPreview, requestChanges } from "../src/signoff.js";
import {
  approvalStatus,
  folderToken,
  signedPdfPathFor,
} from "../src/signoff-store.js";

async function withTempMemoRoot(fn) {
  const prevPhoto = config.photoBackupRoot;
  const prevMemo = config.siteMemoRoot;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-edit-"));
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
    subject: "Edit loop chilled water notice",
    short_subject: "edit loop",
    body_intro: "Refer to site inspection, please note the following.",
    body_items: ["Temporary storage at L1", "Access via G/F"],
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

async function withServer(fn) {
  const { app } = createApp({ password: "", approvePassword: "", approveOtp: false });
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

test("splitBodyParagraphs separates intro from dash bullets", () => {
  const { body_intro, body_items } = splitBodyParagraphs([
    "Refer to site inspection, please note the following.",
    "- Temporary storage at L1",
    "- Access via G/F",
  ]);
  assert.equal(body_intro, "Refer to site inspection, please note the following.");
  assert.deepEqual(body_items, ["Temporary storage at L1", "Access via G/F"]);
});

test("createDraft writes draft-input sidecar; load prefers it", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const side = readDraftInput(made.file_path);
    assert.ok(side);
    assert.equal(side.subject, "Edit loop chilled water notice");
    assert.equal(side.from_name, "Mr. Yin Chan");
    assert.equal(side.photo_blocks[0].images[0], "site-memo/2026-11-18/IMG_chiller_plant.jpg");

    const loaded = await loadDraftForEdit(made.folder_name);
    assert.equal(loaded.source, "sidecar");
    assert.equal(loaded.memo_number, made.memo_number);
    assert.equal(loaded.subject, side.subject);
    assert.equal(loaded.from_name, "Mr. Yin Chan");
    assert.equal(loaded.body_intro, side.body_intro);
    assert.deepEqual(loaded.body_items, side.body_items);
    assert.equal(loaded.photo_blocks.length, 1);
    assert.equal(
      loaded.photo_blocks[0].images[0].relativePath,
      "site-memo/2026-11-18/IMG_chiller_plant.jpg"
    );
  });
});

test("load falls back to parse+extract when sidecar missing", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    fs.unlinkSync(
      made.file_path.replace(/\.doc$/i, ".draft-input.json")
    );
    const loaded = await loadDraftForEdit(made.folder_name);
    assert.equal(loaded.source, "parsed");
    assert.equal(loaded.memo_number, made.memo_number);
    assert.match(loaded.subject, /Edit loop/i);
    assert.equal(loaded.from_name, "Mr. Yin Chan");
    assert.match(loaded.body_intro, /site inspection/i);
    assert.ok(loaded.body_items.length >= 1);
    assert.equal(loaded.photo_blocks.length, 1);
    assert.match(
      loaded.photo_blocks[0].images[0].relativePath,
      /^Local_uploads\//
    );
  });
});

test("updateDraftMemo keeps folder, memo number, and (Draft); no SM bump", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const beforeFolders = fs.readdirSync(config.siteMemoRoot);
    const updated = updateDraftMemo(made.folder_name, {
      date: "08/12/2026",
      from_name: "Mr. Howard Chan",
      subject: "Edit loop chilled water notice — revised",
      copy_to: "",
      body_intro: "Updated intro after request changes.",
      body_items: ["New bullet A"],
      photo_blocks: [
        {
          images: ["site-memo/2026-11-18/IMG_cooling_tower.jpg"],
          caption: "Photo of cooling tower",
        },
      ],
    });
    assert.equal(updated.folder_name, made.folder_name);
    assert.equal(updated.memo_number, made.memo_number);
    assert.equal(updated.file_name, made.file_name);
    assert.ok(/\(Draft\)$/i.test(updated.folder_name));
    assert.equal(fs.readdirSync(config.siteMemoRoot).length, beforeFolders.length);

    const html = readDocHtml(updated.file_path);
    const parsed = parseSiteMemoHtml(html);
    assert.match(parsed.subject, /revised/i);
    assert.equal(parsed.from, "Mr. Howard Chan");
    assert.match(parsed.body.join("\n"), /Updated intro/);
    assert.equal(parsed.photoBlocks.length, 1);
    assert.match(parsed.photoBlocks[0].caption, /cooling tower/i);

    const side = readDraftInput(updated.file_path);
    assert.equal(side.memo_number, made.memo_number);
    assert.equal(side.from_name, "Mr. Howard Chan");
  });
});

test("regenerate after request-changes keeps token and updates preview content", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    requestChanges(made.folder_name, { note: "Fix caption" });
    assert.equal(approvalStatus(made.file_path).state, "changes_requested");

    updateDraftMemo(tok, {
      date: "08/12/2026",
      from_name: "Mr. Yin Chan",
      subject: "Edit loop chilled water notice",
      body_intro: "Intro after UI edit.",
      body_items: ["Fixed caption path"],
      photo_blocks: [
        {
          images: ["site-memo/2026-11-18/IMG_chiller_plant.jpg"],
          caption: "Revised caption",
        },
      ],
    });

    const st = approvalStatus(made.file_path);
    assert.equal(st.state, "changes_edited");
    assert.equal(st.note, "Fix caption");

    const preview = draftPreview(tok);
    assert.equal(preview.folder, made.folder_name);
    assert.match(preview.preview.subject, /Edit loop/i);
    assert.match(preview.preview.photoBlocks[0].caption, /Revised caption/);
    assert.match(preview.preview.body.join("\n"), /Intro after UI edit/);
  });
});

test("regenerate after approve archives signed PDF like request-changes", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const real = deps.renderPdf;
    deps.renderPdf = async (_h, out) => {
      fs.writeFileSync(out, "%PDF-1.4 stub");
      return { pdfPath: out };
    };
    try {
      const pdf = signedPdfPathFor(made.file_path);
      fs.writeFileSync(pdf, "%PDF-1.4 stub");
      fs.writeFileSync(
        made.file_path.replace(/\.doc$/i, ".approval.json"),
        JSON.stringify({
          version: 1,
          status: "approved",
          approvedBy: "KS Ho",
          docSha256: "abc",
          pdfFile: path.basename(pdf),
          pdfPath: pdf,
        })
      );

      updateDraftMemo(made.folder_name, {
        date: "08/12/2026",
        from_name: "Mr. Yin Chan",
        subject: "Edit loop chilled water notice",
        body_intro: "Post-approve edit",
        body_items: ["one"],
        photo_blocks: [
          {
            images: ["site-memo/2026-11-18/IMG_chiller_plant.jpg"],
            caption: "cap",
          },
        ],
      });

      assert.equal(fs.existsSync(pdf), false);
      const archived = fs
        .readdirSync(made.folder_path)
        .filter((f) => /_signed_superseded_.*\.pdf$/.test(f));
      assert.equal(archived.length, 1);
      const st = approvalStatus(made.file_path);
      assert.ok(
        st.state === "changes_requested" || st.state === "changes_edited",
        st.state
      );
      assert.equal(st.hasSignedPdf, false);
    } finally {
      deps.renderPdf = real;
    }
  });
});

test("memoNumberFromDraft reads SM from file name", () => {
  assert.equal(
    memoNumberFromDraft("SM-07 edit loop (Draft)", "Site_Memo_LK-P01043-SM-007.doc"),
    "007"
  );
});

test("HTTP GET edit + PUT regenerate round-trip", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    await withServer(async (base) => {
      const get = await fetch(`${base}/api/drafts/${tok}/edit`);
      assert.equal(get.status, 200);
      const loaded = await get.json();
      assert.equal(loaded.folder_name, made.folder_name);
      assert.equal(loaded.memo_number, made.memo_number);

      const put = await fetch(`${base}/api/drafts/${tok}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          date: "09/12/2026",
          from_name: "Mr. Wai Leung",
          subject: "Edit loop via HTTP",
          body_intro: "HTTP update",
          body_items: ["bullet"],
          photo_blocks: [
            {
              images: ["site-memo/2026-11-18/IMG_chiller_plant.jpg"],
              caption: "HTTP caption",
            },
          ],
        }),
      });
      assert.equal(put.status, 200, await put.clone().text());
      const updated = await put.json();
      assert.equal(updated.folder_name, made.folder_name);
      assert.equal(updated.memo_number, made.memo_number);
      assert.equal(updated.updated, true);

      const preview = await fetch(`${base}/api/drafts/${tok}`);
      assert.equal(preview.status, 200);
      const body = await preview.json();
      assert.match(body.preview.subject, /Edit loop via HTTP/);
      assert.match(body.preview.photoBlocks[0].caption, /HTTP caption/);
      assert.equal(body.preview.from, "Mr. Wai Leung");
    });
  });
});

test("edit route requires Draft UI login when password set; approve view stays open", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    const { app } = createApp({
      password: "author-pw",
      approvePassword: "",
      approveOtp: false,
    });
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    try {
      const edit = await fetch(`${base}/api/drafts/${tok}/edit`, {
        redirect: "manual",
      });
      assert.ok([302, 401].includes(edit.status), `got ${edit.status}`);

      const put = await fetch(`${base}/api/drafts/${tok}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        redirect: "manual",
      });
      assert.ok([302, 401].includes(put.status), `got ${put.status}`);

      assert.equal((await fetch(`${base}/api/drafts/${tok}`)).status, 200);
      assert.equal((await fetch(`${base}/preview/${tok}`)).status, 200);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
