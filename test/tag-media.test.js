import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listPhotos } from "../src/paths.js";
import { config } from "../src/config.js";
import { readMediaTags } from "../src/wa-backup/tags.js";
import {
  parseTagArgs,
  resolveTargetMediaPath,
  tagMediaFile,
} from "../scripts/tag-media.mjs";

function withTempBackupRoot(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-tag-media-"));
  const prev = config.photoBackupRoot;
  config.photoBackupRoot = tmp;
  return Promise.resolve(fn(tmp)).finally(() => {
    config.photoBackupRoot = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

test("parseTagArgs handles flags, repeated captions, and positional file", () => {
  const a = parseTagArgs([
    "Group/2026-12-16/photo.jpg",
    "--sender",
    "85291234567",
    "--date",
    "2026-12-16 17:40:00",
    "-c",
    "5/F pipe",
    "--caption",
    "Chiller room",
    "--merge",
  ]);
  assert.equal(a.file, "Group/2026-12-16/photo.jpg");
  assert.equal(a.sender, "85291234567");
  assert.equal(a.date, "2026-12-16 17:40:00");
  assert.deepEqual(a.captions, ["5/F pipe", "Chiller room"]);
  assert.equal(a.merge, true);
});

test("tagMediaFile writes sidecar + day index and works with listPhotos filters", async () => {
  await withTempBackupRoot((root) => {
    const dayDir = path.join(root, "CMI Group", "2026-12-16");
    fs.mkdirSync(dayDir, { recursive: true });
    const imgPath = path.join(dayDir, "missed.jpg");
    fs.writeFileSync(imgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    const res = tagMediaFile(
      {
        file: "CMI Group/2026-12-16/missed.jpg",
        sender: "85291234567@s.whatsapp.net",
        date: "2026-12-16 17:40",
        captions: ["5/F pipe installation"],
      },
      { backupRoot: root }
    );

    assert.equal(res.tags.sender, "85291234567");
    assert.equal(res.tags.sendDate, "2026-12-16 17:40:00");
    assert.equal(res.tags.caption, "5/F pipe installation");
    assert.equal(res.tags.mediaType, "image");
    assert.ok(Number.isFinite(res.tags.sendTs));
    assert.ok(fs.existsSync(res.sidecar));
    assert.ok(fs.existsSync(path.join(dayDir, "tags.json")));

    const filtered = listPhotos("CMI Group", "2026-12-16", {
      sender: "91234567",
      text: "pipe",
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].tags.caption, "5/F pipe installation");
  });
});

test("tagMediaFile supports PDFs and --merge preserves existing tags", async () => {
  await withTempBackupRoot((root) => {
    const dayDir = path.join(root, "CMI Group", "2026-12-16");
    fs.mkdirSync(dayDir, { recursive: true });
    const pdfPath = path.join(dayDir, "schedule.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.4");

    tagMediaFile(
      {
        file: pdfPath,
        sender: "85290001111",
        date: "2026-12-16 09:00:00",
        captions: ["Delivery Schedule"],
      },
      { backupRoot: root }
    );

    tagMediaFile(
      {
        file: pdfPath,
        captions: ["Updated v2"],
        merge: true,
      },
      { backupRoot: root }
    );

    const saved = readMediaTags(pdfPath);
    assert.equal(saved.sender, "85290001111");
    assert.equal(saved.sendDate, "2026-12-16 09:00:00");
    assert.equal(saved.mediaType, "pdf");
    assert.deepEqual(saved.captions, ["Delivery Schedule", "Updated v2"]);

    assert.throws(
      () => resolveTargetMediaPath(`${pdfPath}.tags.json`, root),
      /tag metadata file/
    );
  });
});
