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
  memoPrintFileName,
  memoSystemFileName,
  printDocPathFor,
  signedBackupDocPathFor,
} from "../src/paths.js";
import { approveDraft, deps, requestChanges } from "../src/signoff.js";
import {
  buildSignedBackupDocHtml,
  pngDataUri,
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-dual-"));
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
    subject: "Dual Word outputs chilled water notice",
    short_subject: "dual word",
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

test("memo naming: system / print / base strip role suffixes", () => {
  assert.match(memoSystemFileName("042"), /_draft_system\.doc$/);
  assert.match(memoPrintFileName("042"), /_print\.doc$/);
  assert.equal(
    memoBaseFromDocFile(memoSystemFileName("042")),
    memoBaseFromDocFile(memoPrintFileName("042"))
  );
  assert.equal(
    memoBaseFromDocFile("Site_Memo_LK-P01043-SM-007_signed_backup.doc"),
    "Site_Memo_LK-P01043-SM-007"
  );
  assert.equal(
    memoBaseFromDocFile("Site_Memo_LK-P01043-SM-007.doc"),
    "Site_Memo_LK-P01043-SM-007"
  );
});

test("createDraftMemo writes system + print .doc pair", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    assert.match(made.file_name, /_draft_system\.doc$/);
    assert.match(made.print_file_name, /_print\.doc$/);
    assert.ok(fs.existsSync(made.file_path));
    assert.ok(fs.existsSync(made.print_file_path));
    assert.equal(
      resolveDraftFolder(made.folder_name).docFile,
      made.file_name,
      "resolveDraftFolder must prefer system doc"
    );
    const system = fs.readFileSync(made.file_path, "utf8");
    const print = fs.readFileSync(made.print_file_path, "utf8");
    assert.match(system, /Yours faithfully,/);
    assert.match(print, /Yours faithfully,/);
    assert.match(system, /Dual Word outputs chilled water notice/);
    assert.match(print, /Dual Word outputs chilled water notice/);
    assert.match(system, /mso-element:header/);
    assert.match(print, /mso-element:header/);
    assert.equal(
      printDocPathFor(made.file_path),
      made.print_file_path
    );
  });
});

test("updateDraftMemo regenerates both system and print docs", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    const updated = updateDraftMemo(made.folder_name, {
      subject: "Updated dual subject",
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
    assert.match(updated.file_name, /_draft_system\.doc$/);
    assert.match(updated.print_file_name, /_print\.doc$/);
    const system = fs.readFileSync(updated.file_path, "utf8");
    const print = fs.readFileSync(updated.print_file_path, "utf8");
    assert.match(system, /Updated dual subject/);
    assert.match(print, /Updated dual subject/);
    assert.match(system, /Cooling tower/);
    assert.match(print, /Cooling tower/);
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

      const rec = readApproval(made.file_path);
      assert.equal(rec.status, "approved");
      assert.equal(rec.backupDocFile, path.basename(backup));
      assert.equal(rec.pdfFile, path.basename(pdf));

      // Print + system docs still present and not treated as approve source mix-up.
      assert.ok(fs.existsSync(made.print_file_path));
      assert.equal(
        resolveDraftFolder(made.folder_name).docFile,
        made.file_name
      );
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

test("buildSignedBackupDocHtml keeps Word header and inserts stamp", () => {
  const stampUri = pngDataUri(fs.readFileSync(STAMP_PNG));
  const sig = pngDataUri(makeSignaturePng());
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
      signatureDataUri: sig,
      stampDataUri: stampUri,
      signedDate: "07/12/2026",
      signerName: "KS Ho",
      signerTitle: "Senior Technical Manager",
    }
  );
  assert.match(html, /mso-element:header/);
  assert.match(html, /sm-stamp/);
  assert.match(html, /sm-signature/);
  assert.match(html, /Date signed: 07\/12\/2026/);
});

test("legacy plain .doc still resolves; auxiliary docs ignored", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    const dir = made.folder_path;
    const legacy = path.join(
      dir,
      `Site_Memo_LK-P01043-SM-${made.memo_number}.doc`
    );
    // Simulate a mixed folder: keep system+print, also drop a decoy backup.
    fs.writeFileSync(
      path.join(dir, `Site_Memo_LK-P01043-SM-${made.memo_number}_signed_backup.doc`),
      "\uFEFFnot-the-system-doc"
    );
    assert.equal(
      resolveDraftFolder(made.folder_name).docFile,
      made.file_name
    );

    // Legacy-only folder: remove dual pair, leave plain name.
    fs.unlinkSync(made.file_path);
    fs.unlinkSync(made.print_file_path);
    fs.writeFileSync(legacy, "\uFEFF<html>legacy</html>");
    const r = resolveDraftFolder(made.folder_name);
    assert.equal(r.docFile, path.basename(legacy));
    assert.equal(
      signedPdfPathFor(r.docPath),
      path.join(dir, `Site_Memo_LK-P01043-SM-${made.memo_number}_signed.pdf`)
    );
  });
});
