import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { config } from "../src/config.js";
import { createDraftMemo } from "../src/create-draft.js";
import { updateDraftMemo } from "../src/draft-edit.js";
import {
  memoBaseFromDocFile,
  memoFileName,
  memoPrintFileName,
  memoSystemFileName,
  signedBackupDocPathFor,
} from "../src/paths.js";
import { approveDraft, deps, requestChanges } from "../src/signoff.js";
import {
  buildSignedBackupDocHtml,
  fitSignaturePt,
  pngDataUri,
  SIG_MAX_HEIGHT_PT,
  SIG_MAX_WIDTH_PT,
  STAMP_IMG_HEIGHT_PT,
  STAMP_IMG_WIDTH_MM,
  STAMP_IMG_WIDTH_PT,
  STAMP_OUTER_DIAMETER_MM,
  STAMP_PNG,
} from "../src/signoff-pdf.js";
import {
  readApproval,
  resolveDraftFolder,
  signedPdfPathFor,
} from "../src/signoff-store.js";
function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function makeSignaturePng({ width = 120, height = 50 } = {}) {
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4);
    for (let x = 0; x < width; x++) {
      if (Math.abs(y - Math.round((x * height) / width)) < 3) {
        row.set([11, 27, 77, 255], 1 + x * 4);
      }
    }
    rows.push(row);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const sigUrl = () => pngDataUri(makeSignaturePng());

async function withTempMemoRoot(fn) {
  const prevPhoto = config.photoBackupRoot;
  const prevMemo = config.siteMemoRoot;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-single-draft-"));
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
    subject: "Single draft Site Memo chilled water notice",
    short_subject: "single draft",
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

test("memo naming: classic single .doc; legacy dual helpers still strip to base", () => {
  assert.match(memoFileName("042"), /^Site_Memo_LK-P01043-SM-042\.doc$/);
  assert.doesNotMatch(memoFileName("042"), /_draft_system|_print/);
  assert.match(memoSystemFileName("042"), /_draft_system\.doc$/);
  assert.match(memoPrintFileName("042"), /_print\.doc$/);
  assert.equal(
    memoBaseFromDocFile(memoFileName("042")),
    memoBaseFromDocFile(memoSystemFileName("042"))
  );
  assert.equal(
    memoBaseFromDocFile(memoFileName("042")),
    memoBaseFromDocFile(memoPrintFileName("042"))
  );
  assert.equal(
    memoBaseFromDocFile("Site_Memo_LK-P01043-SM-007_signed_backup.doc"),
    "Site_Memo_LK-P01043-SM-007"
  );
});

test("createDraftMemo writes one classic .doc only", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    assert.equal(made.file_name, memoFileName(made.memo_number));
    assert.ok(fs.existsSync(made.file_path));
    assert.equal(made.print_file_name, undefined);
    assert.equal(made.print_file_path, undefined);
    const dirFiles = fs.readdirSync(made.folder_path).filter((f) => /\.doc$/i.test(f));
    assert.equal(dirFiles.length, 1);
    assert.equal(dirFiles[0], made.file_name);
    assert.equal(resolveDraftFolder(made.folder_name).docFile, made.file_name);
    const html = fs.readFileSync(made.file_path, "utf8");
    assert.match(html, /Yours faithfully,/);
    assert.match(html, /Single draft Site Memo chilled water notice/);
    assert.match(html, /mso-element:header/);
  });
});

test("updateDraftMemo regenerates the same classic .doc", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    const updated = updateDraftMemo(made.folder_name, {
      subject: "Updated single subject",
      date: "08/12/2026",
      from_name: "Mr. Howard Chan",
      body_intro: "Updated intro.",
      body_items: ["New bullet"],
      photo_blocks: [
        {
          images: ["site-memo/2026-11-18/IMG_cooling_tower.jpg"],
          caption: "Cooling tower",
        },
      ],
    });
    assert.equal(updated.file_name, made.file_name);
    assert.equal(updated.print_file_name, undefined);
    const html = fs.readFileSync(updated.file_path, "utf8");
    assert.match(html, /Updated single subject/);
    assert.match(html, /Cooling tower/);
    const dirFiles = fs.readdirSync(updated.folder_path).filter((f) => /\.doc$/i.test(f));
    assert.equal(dirFiles.length, 1);
  });
});

test("approve writes signed PDF + editable signed_backup.doc with stamp/signature", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const prevRender = deps.renderPdf;
    deps.renderPdf = async (_html, outPath) => {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, "%PDF-1.4 mock\n");
      return { pdfPath: outPath, bytes: 12 };
    };
    try {
      const result = await approveDraft(made.folder_name, {
        signature: sigUrl(),
        date: "07/12/2026",
      });
      const pdf = signedPdfPathFor(made.file_path);
      const backup = signedBackupDocPathFor(made.file_path);
      assert.equal(result.pdfPath, pdf);
      assert.equal(result.backupDocPath, backup);
      assert.ok(fs.existsSync(pdf));
      assert.ok(fs.existsSync(backup));
      assert.match(path.basename(pdf), /_signed\.pdf$/);
      assert.doesNotMatch(path.basename(pdf), /_draft_system_signed/);
      assert.match(path.basename(backup), /_signed_backup\.doc$/);

      const backupHtml = fs.readFileSync(backup, "utf8");
      assert.equal(backupHtml.charCodeAt(0), 0xfeff);
      assert.match(backupHtml, /sm-stamp/);
      assert.match(backupHtml, /sm-signature/);
      assert.match(backupHtml, /Date signed: 07\/12\/2026/);
      assert.match(backupHtml, /mso-element:header/);
      assert.match(backupHtml, /Yours faithfully,/);
      assert.match(
        backupHtml,
        new RegExp(`class="sm-stamp"[^>]*width:${STAMP_IMG_WIDTH_PT}pt;height:${STAMP_IMG_HEIGHT_PT}pt`)
      );

      const rec = readApproval(made.file_path);
      assert.equal(rec.status, "approved");
      assert.equal(rec.backupDocFile, path.basename(backup));
      assert.equal(rec.pdfFile, path.basename(pdf));
      assert.equal(resolveDraftFolder(made.folder_name).docFile, made.file_name);
    } finally {
      deps.renderPdf = prevRender;
    }
  });
});

test("requestChanges archives signed PDF and Word backup", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const prevRender = deps.renderPdf;
    deps.renderPdf = async (_html, outPath) => {
      fs.writeFileSync(outPath, "%PDF-1.4 mock\n");
      return { pdfPath: outPath, bytes: 12 };
    };
    try {
      await approveDraft(made.folder_name, {
        signature: sigUrl(),
        date: "07/12/2026",
      });
      const pdf = signedPdfPathFor(made.file_path);
      const backup = signedBackupDocPathFor(made.file_path);
      assert.ok(fs.existsSync(pdf));
      assert.ok(fs.existsSync(backup));

      requestChanges(made.folder_name, { note: "Fix caption" });
      assert.equal(fs.existsSync(pdf), false);
      assert.equal(fs.existsSync(backup), false);
      const dir = path.dirname(made.file_path);
      assert.ok(
        fs.readdirSync(dir).some((f) => /_signed_superseded_.*\.pdf$/.test(f))
      );
      assert.ok(
        fs
          .readdirSync(dir)
          .some((f) => /_signed_backup_superseded_.*\.doc$/.test(f))
      );
    } finally {
      deps.renderPdf = prevRender;
    }
  });
});

test("buildSignedBackupDocHtml stamp/signature sizes match PDF constants", () => {
  assert.equal(STAMP_OUTER_DIAMETER_MM, 17);
  assert.equal(SIG_MAX_WIDTH_PT, 190);
  assert.equal(SIG_MAX_HEIGHT_PT, 66);
  assert.ok(STAMP_IMG_WIDTH_PT > 0);
  assert.ok(
    Math.abs(STAMP_IMG_WIDTH_PT - (STAMP_IMG_WIDTH_MM * 72) / 25.4) < 0.02
  );

  const stampUri = pngDataUri(fs.readFileSync(STAMP_PNG));
  const largeSig = pngDataUri(makeSignaturePng({ width: 800, height: 400 }));
  const fit = fitSignaturePt(800, 400);
  assert.ok(fit.widthPt <= SIG_MAX_WIDTH_PT);
  assert.ok(fit.heightPt <= SIG_MAX_HEIGHT_PT);

  const html = buildSignedBackupDocHtml(
    `<html><head></head><body>
<p class="MsoNormal">Yours faithfully,</p>
<p class="MsoNormal">For and on behalf of</p>
<p class="MsoNormal">Lap Kei Engineering Co., Ltd.</p>
<p class="MsoNormal">&nbsp;</p>
<p class="MsoNormal">KS Ho</p>
<p class="MsoNormal">Senior Technical Manager</p>
<table id="hrdftrtbl"><tr><td><div style='mso-element:header' id="h1"><img src="data:image/png;base64,aaa"/></div></td></tr></table>
</body></html>`,
    {
      signatureDataUri: largeSig,
      stampDataUri: stampUri,
      signedDate: "07/12/2026",
      signerName: "KS Ho",
      signerTitle: "Senior Technical Manager",
    }
  );
  assert.match(html, /mso-element:header/);
  assert.match(
    html,
    new RegExp(
      `class="sm-stamp"[^>]*width:${STAMP_IMG_WIDTH_PT}pt;height:${STAMP_IMG_HEIGHT_PT}pt`
    )
  );
  assert.match(
    html,
    new RegExp(
      `class="sm-signature"[^>]*width:${fit.widthPt}pt;height:${fit.heightPt}pt`
    )
  );
  assert.doesNotMatch(html, /max-width:/);
  assert.match(html, /Date signed: 07\/12\/2026/);
});

test("legacy dual *_draft_system.doc still resolves; auxiliary docs ignored", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    const dir = made.folder_path;
    const classic = made.file_path;
    const system = path.join(
      dir,
      `Site_Memo_LK-P01043-SM-${made.memo_number}_draft_system.doc`
    );
    const print = path.join(
      dir,
      `Site_Memo_LK-P01043-SM-${made.memo_number}_print.doc`
    );

    fs.writeFileSync(
      path.join(dir, `Site_Memo_LK-P01043-SM-${made.memo_number}_signed_backup.doc`),
      "\uFEFFnot-the-system-doc"
    );
    assert.equal(resolveDraftFolder(made.folder_name).docFile, made.file_name);

    // Prefer classic over dual leftovers.
    fs.writeFileSync(system, "\uFEFF<html>system</html>");
    fs.writeFileSync(print, "\uFEFF<html>print</html>");
    assert.equal(resolveDraftFolder(made.folder_name).docFile, path.basename(classic));

    // Dual-only folder: remove classic; prefer *_draft_system.doc over *_print.
    fs.unlinkSync(classic);
    const r = resolveDraftFolder(made.folder_name);
    assert.equal(r.docFile, path.basename(system));
    assert.equal(
      signedPdfPathFor(r.docPath),
      path.join(dir, `Site_Memo_LK-P01043-SM-${made.memo_number}_signed.pdf`)
    );
  });
});
