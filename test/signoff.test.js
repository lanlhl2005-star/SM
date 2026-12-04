import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { config } from "../src/config.js";
import { createDraftMemo } from "../src/create-draft.js";
import { parseSiteMemoHtml, readDocHtml } from "../src/memo-parse.js";
import {
  decodeSignatureDataUrl,
  parseSignedDate,
  signatureHasInk,
} from "../src/signature.js";
import { createApp } from "../src/server.js";
import { approveDraft, deps, draftPreview, requestChanges } from "../src/signoff.js";
import {
  buildSignedPdf,
  buildSignedPdfHtml,
  findBrowser,
  letterheadHeaderTemplate,
  pngDataUri,
  renderPdf,
  STAMP_PNG,
} from "../src/signoff-pdf.js";
import {
  approvalStatus,
  listDrafts,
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

/** RGBA PNG; `ink` draws a dark diagonal stroke on a transparent canvas. */
function makeSignaturePng({ width = 120, height = 50, ink = true } = {}) {
  const rows = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4);
    if (ink) {
      for (let x = 0; x < width; x++) {
        if (Math.abs(y - Math.round((x * height) / width)) < 3) {
          row.set([11, 27, 77, 255], 1 + x * 4);
        }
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

const sigUrl = (opts) => pngDataUri(makeSignaturePng(opts));

async function withTempMemoRoot(fn) {
  const prevPhoto = config.photoBackupRoot;
  const prevMemo = config.siteMemoRoot;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-signoff-"));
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
    subject: "Signoff test chilled water notice",
    short_subject: "signoff test",
    body_intro: "Refer to site inspection, please note the following.",
    body_items: ["Temporary storage at L1", "Access via G/F"],
    photo_blocks: [
      {
        images: ["site-memo/2026-11-18/IMG_chiller_plant.jpg"],
        caption: "Photo of 14/F Chiller Plant",
      },
      {
        images: [
          "site-memo/2026-11-18/IMG_cooling_tower.jpg",
          "site-memo/2026-11-18/IMG_corridor.jpg",
        ],
        caption: "Photo of R/F Cooling Tower & corridor",
      },
    ],
    ...extra,
  });
}

test("signature: decode, ink detection, and date parsing", () => {
  const png = decodeSignatureDataUrl(sigUrl());
  assert.ok(signatureHasInk(png));
  assert.equal(signatureHasInk(makeSignaturePng({ ink: false })), false);
  assert.throws(() => decodeSignatureDataUrl("data:image/jpeg;base64,AAAA"), /PNG/);
  assert.throws(() => decodeSignatureDataUrl("nope"), /PNG/);
  assert.equal(parseSignedDate("5/1/2027"), "05/01/2027");
  assert.equal(parseSignedDate("", new Date(2026, 11, 4)), "04/12/2026");
  assert.throws(() => parseSignedDate("31/02/2026"), /real calendar/);
  assert.throws(() => parseSignedDate("2026-12-04"), /DD\/MM\/YYYY/);
});

test("parseSiteMemoHtml reads meta, body and photo blocks from a generated draft", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft({ from_name: "Mr. Yin Chan", date: "04/12/2026" });
    const p = parseSiteMemoHtml(readDocHtml(made.file_path));
    assert.equal(p.parsed, true);
    assert.equal(p.from, "Mr. Yin Chan");
    assert.equal(p.date, "04/12/2026");
    assert.equal(p.subject, "Signoff test chilled water notice");
    assert.match(p.ref, /^LK\/P01043\/SM\/\d+$/);
    assert.deepEqual(p.body, [
      "Refer to site inspection, please note the following.",
      "- Temporary storage at L1",
      "- Access via G/F",
    ]);
    assert.equal(p.photoBlocks.length, 2);
    assert.equal(p.photoBlocks[0].images.length, 1);
    assert.equal(p.photoBlocks[1].images.length, 2);
    assert.equal(p.photoBlocks[1].caption, "Photo of R/F Cooling Tower & corridor");
  });
});

test("binary Word .doc is rejected for preview/PDF with a clear error", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    fs.writeFileSync(made.file_path, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0]));
    assert.throws(() => readDocHtml(made.file_path), /binary/);
    const prev = draftPreview(made.folder_name);
    assert.equal(prev.preview, null);
    assert.match(prev.previewError, /binary/);
  });
});

test("resolveDraftFolder only allows (Draft) folders and ignores Word lock files", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    assert.throws(() => resolveDraftFolder("../x (Draft)"), /Not a Draft/);
    assert.throws(() => resolveDraftFolder("SM-01 x (Submitted)"), /Not a Draft/);
    assert.throws(() => resolveDraftFolder("SM-99 none (Draft)"), /not found/);
    fs.writeFileSync(path.join(made.folder_path, "~$te_Memo.doc"), "lock");
    assert.equal(resolveDraftFolder(made.folder_name).docFile, made.file_name);
  });
});

test("buildSignedPdfHtml overlays stamp + signature above KS Ho / Senior Technical Manager", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    const docHtml = readDocHtml(made.file_path);
    const { html, letterheadSrc } = buildSignedPdf(docHtml, {
      signatureDataUri: sigUrl(),
      stampDataUri: pngDataUri(fs.readFileSync(STAMP_PNG)),
      signedDate: "04/12/2026",
    });
    const stamp = html.indexOf('class="sm-stamp"');
    const sig = html.indexOf('class="sm-signature"');
    const name = html.indexOf(">KS Ho</p>");
    const title = html.indexOf(">Senior Technical Manager</p>");
    assert.ok(stamp > 0 && sig > 0 && name > sig && title > name, "order: overlay then name/title");
    assert.ok(html.indexOf("Yours faithfully,") < stamp);
    assert.match(html, /Date signed: 04\/12\/2026/);
    assert.match(letterheadHeaderTemplate(letterheadSrc), /<img src="data:image\/png;base64,/);
    assert.ok(letterheadSrc.startsWith("data:image/png;base64,"));
    assert.doesNotMatch(html, /<table id="hrdftrtbl"/);
    assert.equal(html.match(/>KS Ho<\/p>/g).length, 1);
  });
});

test("approveDraft writes signed PDF + sidecar next to the .doc; folder stays (Draft)", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const real = deps.renderPdf;
    let seenHtml = "";
    deps.renderPdf = async (html, out) => {
      seenHtml = html;
      fs.writeFileSync(out, "%PDF-1.4 stub");
      return { pdfPath: out };
    };
    try {
      await assert.rejects(
        approveDraft(made.folder_name, { signature: sigUrl({ ink: false }) }),
        /Signature is required/
      );
      assert.equal(readApproval(made.file_path), null);

      const res = await approveDraft(made.folder_name, {
        signature: sigUrl(),
        date: "04/12/2026",
        note: "ok",
      });
      assert.match(seenHtml, /sm-signature/);
      const pdf = signedPdfPathFor(made.file_path);
      assert.equal(path.dirname(pdf), made.folder_path);
      assert.equal(res.pdfPath, pdf);
      assert.ok(fs.existsSync(pdf));

      const rec = readApproval(made.file_path);
      assert.equal(rec.status, "approved");
      assert.equal(rec.approvedBy, "KS Ho");
      assert.equal(rec.approvedByTitle, "Senior Technical Manager");
      assert.equal(rec.signedDate, "04/12/2026");
      assert.equal(rec.pdfPath, pdf);
      assert.ok(rec.approvedAt);

      const st = approvalStatus(made.file_path);
      assert.equal(st.state, "approved");
      assert.equal(st.label, "Approved – awaiting send");
      assert.ok(fs.existsSync(made.folder_path));
      assert.match(made.folder_name, /\(Draft\)$/);
      assert.equal(listDrafts()[0].status.state, "approved");

      await assert.rejects(
        approveDraft(made.folder_name, { signature: sigUrl() }),
        /Already approved/
      );

      fs.appendFileSync(made.file_path, "\n<!-- edited -->");
      assert.equal(approvalStatus(made.file_path).state, "approved_stale");
    } finally {
      deps.renderPdf = real;
    }
  });
});

test("requestChanges records status + note without a PDF", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    requestChanges(made.folder_name, { note: "Fix caption 2" });
    const st = approvalStatus(made.file_path);
    assert.equal(st.state, "changes_requested");
    assert.equal(st.note, "Fix caption 2");
    assert.equal(st.hasSignedPdf, false);
  });
});

async function withServer(password, fn) {
  const { app } = createApp({ password });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("approve routes share the Draft UI password gate and work end to end", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const real = deps.renderPdf;
    deps.renderPdf = async (_html, out) => {
      fs.writeFileSync(out, "%PDF-1.4 stub");
      return { pdfPath: out };
    };
    try {
      await withServer("pw-test", async (base) => {
        const page = `${base}/approve/${encodeURIComponent(made.folder_name)}`;
        const gated = await fetch(page, { redirect: "manual" });
        assert.equal(gated.status, 302);
        assert.match(gated.headers.get("location"), /^\/login\?next=/);
        const api401 = await fetch(`${base}/api/drafts`);
        assert.equal(api401.status, 401);

        const login = await fetch(`${base}/login`, {
          method: "POST",
          redirect: "manual",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: "password=pw-test",
        });
        const cookie = login.headers.get("set-cookie").split(";")[0];
        const H = { Cookie: cookie, "Content-Type": "application/json" };

        assert.equal((await fetch(page, { headers: H })).status, 200);
        const list = await (await fetch(`${base}/api/drafts`, { headers: H })).json();
        assert.equal(list.drafts[0].status.state, "draft");
        assert.equal(list.signer.name, "KS Ho");

        const url = `${base}/api/drafts/${encodeURIComponent(made.folder_name)}`;
        const prev = await (await fetch(url, { headers: H })).json();
        assert.equal(prev.preview.subject, "Signoff test chilled water notice");
        const img = await fetch(`${base}${prev.preview.photoBlocks[0].images[0]}`, { headers: H });
        assert.equal(img.status, 200);
        assert.match(img.headers.get("content-type"), /image\/jpeg/);

        const blank = await fetch(`${url}/approve`, {
          method: "POST",
          headers: H,
          body: JSON.stringify({ signature: sigUrl({ ink: false }) }),
        });
        assert.equal(blank.status, 400);

        const ok = await fetch(`${url}/approve`, {
          method: "POST",
          headers: H,
          body: JSON.stringify({ signature: sigUrl(), date: "04/12/2026" }),
        });
        assert.equal(ok.status, 201);
        const body = await ok.json();
        assert.equal(body.status.state, "approved");

        const pdf = await fetch(`${url}/signed-pdf`, { headers: H });
        assert.equal(pdf.status, 200);
        assert.match(pdf.headers.get("content-type"), /pdf/);
      });
    } finally {
      deps.renderPdf = real;
    }
  });
});

test(
  "real headless render produces a PDF with the signature block",
  { skip: findBrowser() ? false : "no Edge/Chrome found" },
  async () => {
    await withTempMemoRoot(async () => {
      const made = makeDraft();
      const html = buildSignedPdfHtml(readDocHtml(made.file_path), {
        signatureDataUri: sigUrl({ width: 300, height: 100 }),
        stampDataUri: pngDataUri(fs.readFileSync(STAMP_PNG)),
        signedDate: "04/12/2026",
      });
      const out = path.join(made.folder_path, "render-test.pdf");
      await renderPdf(html, out);
      const buf = fs.readFileSync(out);
      assert.equal(buf.subarray(0, 5).toString("latin1"), "%PDF-");
      assert.ok(buf.length > 20000);
    });
  }
);
