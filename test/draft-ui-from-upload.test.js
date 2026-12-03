import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { config } from "../src/config.js";
import { createDraftMemo } from "../src/create-draft.js";
import {
  defaultFromOption,
  fromOptionList,
  resolveFromName,
} from "../src/from-options.js";
import { buildSiteMemoHtml } from "../src/generate-doc.js";
import { listDayFolders, listPhotos, resolvePhotoPath } from "../src/paths.js";
import { createApp } from "../src/server.js";
import { UPLOAD_GROUP, saveLocalUpload } from "../src/uploads.js";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const JPEG_MIN = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
  Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"),
  Buffer.from([0xff, 0xd9]),
]);

function withTempRoots(fn) {
  const prevPhoto = config.photoBackupRoot;
  const prevMemo = config.siteMemoRoot;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-upload-"));
  config.photoBackupRoot = path.join(tmp, "photos");
  config.siteMemoRoot = path.join(tmp, "memos");
  fs.mkdirSync(config.photoBackupRoot, { recursive: true });
  fs.mkdirSync(config.siteMemoRoot, { recursive: true });
  return Promise.resolve(fn(tmp)).finally(() => {
    config.photoBackupRoot = prevPhoto;
    config.siteMemoRoot = prevMemo;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

test("From options are exactly the five names; default matches project sender", () => {
  assert.deepEqual(fromOptionList(), [
    "Howard Chan",
    "Yin Chan",
    "David Chung",
    "Wai Leung",
    "Jacky Feng",
  ]);
  assert.equal(defaultFromOption(), "Howard Chan");
});

test("resolveFromName: blank/default keep project wording, others as listed, invalid rejected", () => {
  assert.equal(resolveFromName(""), config.projectLocked.from_name);
  assert.equal(resolveFromName("Howard Chan"), config.projectLocked.from_name);
  assert.equal(resolveFromName("David Chung"), "David Chung");
  assert.equal(resolveFromName("jacky feng"), "Jacky Feng");
  assert.throws(() => resolveFromName("Someone Else"), /Invalid From/);
});

test("generated HTML uses selected From", () => {
  const html = buildSiteMemoHtml({
    date: "01/01/2026",
    memo_number: "001",
    from_name: "Wai Leung",
    subject: "x",
    body_items: [],
    photo_blocks: [],
  });
  assert.match(html, />Wai Leung</);
  assert.doesNotMatch(html, /Howard Chan/);
});

test("saveLocalUpload stores under Local_uploads/day and resolves like backup photos", async () => {
  await withTempRoots(() => {
    const a = saveLocalUpload({ name: "IMG 001.png", buffer: PNG_1PX });
    const b = saveLocalUpload({ name: "IMG 001.png", buffer: PNG_1PX });
    assert.notEqual(a.relativePath, b.relativePath);
    assert.match(a.relativePath, new RegExp(`^${UPLOAD_GROUP}/\\d{4}-\\d{2}-\\d{2}/\\d{6}_IMG 001\\.png$`));
    assert.ok(fs.existsSync(resolvePhotoPath(a.relativePath)));
    assert.ok(listDayFolders(UPLOAD_GROUP).includes(a.day));
    assert.equal(listPhotos(UPLOAD_GROUP, a.day).length, 2);
    const j = saveLocalUpload({ name: "../../evil.txt", buffer: JPEG_MIN });
    assert.match(j.name, /evil\.jpg$/);
    assert.ok(j.relativePath.startsWith(`${UPLOAD_GROUP}/`));
  });
});

test("saveLocalUpload rejects non-images, empty and HEIC", async () => {
  await withTempRoots(() => {
    assert.throws(() => saveLocalUpload({ name: "a.jpg", buffer: Buffer.from("hello world, not an image") }), /Not a supported image/);
    assert.throws(() => saveLocalUpload({ name: "a.jpg", buffer: Buffer.alloc(0) }), /Empty/);
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic", "latin1"), Buffer.alloc(16)]);
    assert.throws(() => saveLocalUpload({ name: "a.heic", buffer: heic }), /HEIC/);
  });
});

test("createDraftMemo writes selected From and accepts an uploaded photo", async () => {
  await withTempRoots(() => {
    const up = saveLocalUpload({ name: "phone.png", buffer: PNG_1PX });
    const out = createDraftMemo({
      subject: "Upload test",
      from_name: "Jacky Feng",
      photo_blocks: [{ images: [up.relativePath], caption: "From phone" }],
    });
    const doc = fs.readFileSync(out.file_path, "utf8");
    assert.match(doc, />Jacky Feng</);
    assert.equal(out.photo_count, 1);
    assert.throws(
      () => createDraftMemo({ subject: "Bad", from_name: "Nobody" }),
      /Invalid From/
    );
  });
});

test("POST /api/upload + /api/defaults over HTTP", async () => {
  await withTempRoots(async () => {
    const { app } = createApp({ password: "" });
    const server = await new Promise((resolve) => {
      const s = http.createServer(app).listen(0, "127.0.0.1", () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const defaults = await fetch(`${base}/api/defaults`).then((r) => r.json());
      assert.equal(defaults.from.default, "Howard Chan");
      assert.equal(defaults.from.options.length, 5);

      const res = await fetch(`${base}/api/upload?name=${encodeURIComponent("snap shot.png")}`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: PNG_1PX,
      });
      assert.equal(res.status, 201);
      const saved = await res.json();
      const file = await fetch(`${base}/api/photo-file?path=${encodeURIComponent(saved.relativePath)}`);
      assert.equal(file.status, 200);

      const bad = await fetch(`${base}/api/upload?name=x.txt`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "nope nope nope nope",
      });
      assert.equal(bad.status, 400);
    } finally {
      server.close();
    }
  });
});
