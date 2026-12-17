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
import { UPLOAD_GROUP, isHeic, saveLocalUpload } from "../src/uploads.js";

function localDayOf(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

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

test("From options include all six names; default matches project sender", () => {
  assert.deepEqual(fromOptionList(), [
    "Mr. Howard Chan",
    "Mr. Yin Chan",
    "Mr. David Chung",
    "Mr. Wai Leung",
    "Mr. Jacky Feng",
    "Mr. Kyle Tsang",
  ]);
  assert.equal(defaultFromOption(), "Mr. Howard Chan");
});

test("resolveFromName: every pick prints with Mr., with or without it typed; invalid rejected", () => {
  assert.equal(resolveFromName(""), config.projectLocked.from_name);
  assert.equal(resolveFromName("Mr. Howard Chan"), "Mr. Howard Chan");
  assert.equal(resolveFromName("Howard Chan"), "Mr. Howard Chan");
  assert.equal(resolveFromName("David Chung"), "Mr. David Chung");
  assert.equal(resolveFromName("mr. jacky feng"), "Mr. Jacky Feng");
  assert.equal(resolveFromName("Yin Chan"), "Mr. Yin Chan");
  assert.equal(resolveFromName("Mr Wai Leung"), "Mr. Wai Leung");
  assert.equal(resolveFromName("Kyle Tsang"), "Mr. Kyle Tsang");
  assert.throws(() => resolveFromName("Someone Else"), /Invalid From/);
});

test("generated HTML uses selected From", () => {
  const html = buildSiteMemoHtml({
    date: "01/01/2026",
    memo_number: "001",
    from_name: "Mr. Wai Leung",
    subject: "x",
    body_items: [],
    photo_blocks: [],
  });
  assert.match(html, />Mr\. Wai Leung</);
  assert.doesNotMatch(html, /Howard Chan/);
});

test("saveLocalUpload stores under Local_uploads/day and resolves like backup photos", async () => {
  await withTempRoots(async () => {
    const a = await saveLocalUpload({ name: "IMG 001.png", buffer: PNG_1PX });
    const b = await saveLocalUpload({ name: "IMG 001.png", buffer: PNG_1PX });
    assert.notEqual(a.relativePath, b.relativePath);
    assert.match(a.relativePath, new RegExp(`^${UPLOAD_GROUP}/\\d{4}-\\d{2}-\\d{2}/\\d{6}_IMG 001\\.png$`));
    assert.ok(fs.existsSync(resolvePhotoPath(a.relativePath)));
    assert.ok(listDayFolders(UPLOAD_GROUP).includes(a.day));
    assert.equal(listPhotos(UPLOAD_GROUP, a.day).length, 2);
    const j = await saveLocalUpload({ name: "../../evil.txt", buffer: JPEG_MIN });
    assert.match(j.name, /evil\.jpg$/);
    assert.ok(j.relativePath.startsWith(`${UPLOAD_GROUP}/`));
  });
});

const HEIC_FIXTURE = fs.readFileSync(
  new URL("./fixtures/iphone-sample.heic", import.meta.url)
);

test("saveLocalUpload rejects non-images and empty uploads", async () => {
  await withTempRoots(async () => {
    await assert.rejects(saveLocalUpload({ name: "a.jpg", buffer: Buffer.from("hello world, not an image") }), /Not a supported image/);
    await assert.rejects(saveLocalUpload({ name: "a.jpg", buffer: Buffer.alloc(0) }), /Empty/);
    await assert.rejects(saveLocalUpload({ name: "a.pdf", buffer: Buffer.from("%PDF-1.4 not an image at all") }), /Not a supported image/);
  });
});

test("saveLocalUpload converts HEIC/HEIF to a real JPEG under Local_uploads", async () => {
  await withTempRoots(async () => {
    assert.ok(isHeic(HEIC_FIXTURE));
    for (const name of ["IMG_0001.HEIC", "IMG_0002.heif", "no-extension"]) {
      const up = await saveLocalUpload({ name, buffer: HEIC_FIXTURE });
      assert.equal(up.convertedFromHeic, true);
      assert.match(up.name, /\.jpg$/);
      assert.ok(up.relativePath.startsWith(`${UPLOAD_GROUP}/`));
      const bytes = fs.readFileSync(resolvePhotoPath(up.relativePath));
      assert.deepEqual([...bytes.subarray(0, 3)], [0xff, 0xd8, 0xff]);
      assert.equal(bytes.length, up.size);
      assert.ok(!isHeic(bytes));
    }
    const listed = listPhotos(UPLOAD_GROUP, localDayOf(new Date()));
    assert.equal(listed.length, 3);
    assert.ok(listed.every((p) => /\.jpg$/i.test(p.name)));
  });
});

test("saveLocalUpload reports a broken HEIC clearly", async () => {
  await withTempRoots(async () => {
    const bad = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypheic", "latin1"), Buffer.alloc(16)]);
    await assert.rejects(saveLocalUpload({ name: "a.heic", buffer: bad }), /Could not convert HEIC/);
  });
});

test("createDraftMemo writes selected From (with Mr.) and embeds a converted HEIC photo", async () => {
  await withTempRoots(async () => {
    const up = await saveLocalUpload({ name: "phone.heic", buffer: HEIC_FIXTURE });
    const out = createDraftMemo({
      subject: "Upload test",
      from_name: "Jacky Feng",
      photo_blocks: [{ images: [up.relativePath], caption: "From phone" }],
    });
    const doc = fs.readFileSync(out.file_path, "utf8");
    assert.match(doc, />Mr\. Jacky Feng</);
    assert.match(doc, /data:image\/jpeg;base64,/);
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
      assert.equal(defaults.from.default, "Mr. Howard Chan");
      assert.equal(defaults.from.options.length, 6);
      assert.equal(defaults.from.options.at(-1), "Mr. Kyle Tsang");

      const res = await fetch(`${base}/api/upload?name=${encodeURIComponent("snap shot.png")}`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: PNG_1PX,
      });
      assert.equal(res.status, 201);
      const saved = await res.json();
      const file = await fetch(`${base}/api/photo-file?path=${encodeURIComponent(saved.relativePath)}`);
      assert.equal(file.status, 200);

      const heic = await fetch(`${base}/api/upload?name=IMG_1.HEIC`, {
        method: "POST",
        headers: { "Content-Type": "image/heic" },
        body: HEIC_FIXTURE,
      });
      assert.equal(heic.status, 201);
      const heicSaved = await heic.json();
      assert.match(heicSaved.relativePath, /\.jpg$/);
      assert.equal(heicSaved.convertedFromHeic, true);
      const heicFile = await fetch(`${base}/api/photo-file?path=${encodeURIComponent(heicSaved.relativePath)}`);
      assert.equal(heicFile.status, 200);
      assert.match(heicFile.headers.get("content-type") || "", /jpeg/);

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
