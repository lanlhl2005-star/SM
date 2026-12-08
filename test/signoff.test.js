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
import {
  approveDraft,
  approveUrlPath,
  deps,
  draftPreview,
  previewPdfFile,
  previewUrlPath,
  requestChanges,
} from "../src/signoff.js";
import {
  buildSignedPdf,
  buildSignedPdfHtml,
  buildUnsignedPdf,
  findBrowser,
  letterheadHeaderTemplate,
  pngDataUri,
  renderPdf,
  STAMP_IMG_WIDTH_MM,
  STAMP_OUTER_DIAMETER_MM,
  STAMP_PNG,
} from "../src/signoff-pdf.js";
import {
  approvalStatus,
  folderFromToken,
  folderToken,
  legacyFolderToken,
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
    assert.equal(STAMP_OUTER_DIAMETER_MM, 17);
    assert.match(
      html,
      new RegExp(`class="sm-stamp"[^>]*width:${STAMP_IMG_WIDTH_MM}mm;height:auto`)
    );
    assert.match(html, /Date signed: 04\/12\/2026/);
    assert.match(letterheadHeaderTemplate(letterheadSrc), /<img src="data:image\/png;base64,/);
    assert.ok(letterheadSrc.startsWith("data:image/png;base64,"));
    assert.doesNotMatch(html, /<table id="hrdftrtbl"/);
    assert.equal(html.match(/>KS Ho<\/p>/g).length, 1);
  });
});

test("unsigned PDF preview keeps layout but omits stamp, signature, and Date signed", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    const docHtml = readDocHtml(made.file_path);
    const { html, letterheadSrc } = buildUnsignedPdf(docHtml);
    assert.match(html, /sm-sign-block-unsigned/);
    assert.doesNotMatch(html, /class="sm-stamp"/);
    assert.doesNotMatch(html, /class="sm-signature"/);
    assert.doesNotMatch(html, /Date signed:/);
    assert.match(html, />KS Ho<\/p>/);
    assert.match(html, />Senior Technical Manager<\/p>/);
    assert.ok(html.indexOf("Yours faithfully,") < html.indexOf("sm-sign-block-unsigned"));
    assert.ok(letterheadSrc.startsWith("data:image/png;base64,"));
    assert.doesNotMatch(html, /<table id="hrdftrtbl"/);
    // Signed path still overlays when unsigned is not set.
    const signed = buildSignedPdfHtml(docHtml, {
      signatureDataUri: sigUrl(),
      stampDataUri: pngDataUri(fs.readFileSync(STAMP_PNG)),
      signedDate: "08/12/2026",
    });
    assert.match(signed, /class="sm-stamp"/);
    assert.match(signed, /Date signed: 08\/12\/2026/);
    // Clearer 840×807 stamp asset still sizes outer ink circle to 17 mm on A4.
    assert.equal(STAMP_OUTER_DIAMETER_MM, 17);
    assert.equal(STAMP_IMG_WIDTH_MM, 19);
    assert.match(
      signed,
      new RegExp(`class="sm-stamp"[^>]*width:${STAMP_IMG_WIDTH_MM}mm;height:auto`)
    );
  });
});

test("GET preview-pdf persists unsigned PDF beside the .doc and serves it without Draft UI login", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    const expectedPath = made.file_path.replace(/\.doc$/i, "_preview_unsigned.pdf");
    const real = deps.renderPdf;
    let seenHtml = "";
    let renderCount = 0;
    deps.renderPdf = async (html, out) => {
      seenHtml = html;
      renderCount += 1;
      fs.writeFileSync(out, "%PDF-1.4 unsigned-preview");
      return { pdfPath: out, bytes: 24 };
    };
    try {
      await withServer2({ password: "pw" }, async (base) => {
        const res = await fetch(`${base}/api/drafts/${tok}/preview-pdf`);
        assert.equal(res.status, 200);
        assert.match(res.headers.get("content-type") || "", /pdf/);
        const body = Buffer.from(await res.arrayBuffer());
        assert.ok(body.toString("latin1").startsWith("%PDF"));
        assert.match(seenHtml, /sm-sign-block-unsigned/);
        assert.doesNotMatch(seenHtml, /class="sm-stamp"/);
        assert.doesNotMatch(seenHtml, /class="sm-signature"/);

        assert.equal(expectedPath, await previewPdfFile(made.folder_name));
        assert.ok(fs.existsSync(expectedPath));
        assert.equal(fs.readFileSync(expectedPath, "utf8"), "%PDF-1.4 unsigned-preview");
        // Fresh on-disk file is reused (no second render).
        const again = await previewPdfFile(made.folder_name);
        assert.equal(again, expectedPath);
        assert.equal(renderCount, 1);

        const api = await fetch(`${base}/api/drafts/${tok}`);
        assert.equal(api.status, 200);
        const d = await api.json();
        assert.equal(d.status.hasUnsignedPdf, true);
        assert.equal(d.status.unsignedPdfFile, path.basename(expectedPath));
      });
    } finally {
      deps.renderPdf = real;
    }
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
  const { app } = createApp({ password, approveOtp: false });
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
        assert.equal(blank.status, 401, "Draft session alone cannot approve");
        const blankPw = await fetch(`${url}/approve`, {
          method: "POST",
          headers: H,
          body: JSON.stringify({ signature: sigUrl({ ink: false }), approvePassword: "pw-test" }),
        });
        assert.equal(blankPw.status, 400);

        const ok = await fetch(`${url}/approve`, {
          method: "POST",
          headers: H,
          body: JSON.stringify({ signature: sigUrl(), date: "04/12/2026", approvePassword: "pw-test" }),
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

async function withServer2(opts, fn) {
  // Password-path tests disable OTP so ambient SMTP env cannot flip the gate.
  const { app } = createApp({ approveOtp: false, ...opts });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function mockOtp(overrides = {}) {
  /** @type {string[]} */
  const sent = [];
  return {
    sent,
    opts: {
      email: "approver@example.test",
      smtp: {
        host: "smtp.example.test",
        port: 25,
        user: "smtp@example.test",
        pass: "smtp-secret",
      },
      ttlMs: 5 * 60 * 1000,
      sendLimit: 3,
      verifyLimit: 8,
      windowMs: 10 * 60 * 1000,
      sendMail: async (msg) => {
        sent.push(msg);
      },
      ...overrides,
    },
  };
}

async function loginCookie(base, password, next = "/") {
  const res = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `password=${encodeURIComponent(password)}&next=${encodeURIComponent(next)}`,
  });
  return { res, cookie: (res.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ") };
}

test("share URLs use a link-safe opaque token: no spaces, parentheses, or percent escapes needed", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    assert.match(made.folder_name, / \(Draft\)$/);
    for (const p of [approveUrlPath(made.folder_name), previewUrlPath(made.folder_name), made.approve_path]) {
      assert.match(p, /^\/(approve|preview)\/[A-Za-z0-9_-]+$/);
    }
    const tok = folderToken(made.folder_name);
    assert.equal(folderFromToken(tok), made.folder_name);
    assert.equal(resolveDraftFolder(tok).folder, made.folder_name);
    // Opaque tokens are random — not base64url(folder name).
    assert.notEqual(tok, Buffer.from(made.folder_name, "utf8").toString("base64url"));
    assert.equal(folderFromToken("SM-15 4567 (Draft)"), null);
    assert.throws(() => folderToken("not a draft"), (err) => err.code === "BAD_FOLDER");
  });
});

test("legacy base64url approve tokens still resolve during migration", async () => {
  await withTempMemoRoot(() => {
    const made = makeDraft();
    const legacy = legacyFolderToken(made.folder_name);
    assert.notEqual(folderToken(made.folder_name), legacy);
    assert.equal(folderFromToken(legacy), made.folder_name);
    assert.equal(resolveDraftFolder(legacy).folder, made.folder_name);
  });
});

test("server accepts token, percent-encoded folder, and legacy encoded links", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    await withServer2({ password: "" }, async (base) => {
      const enc = encodeURIComponent(made.folder_name).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"));
      for (const ref of [folderToken(made.folder_name), encodeURIComponent(made.folder_name), enc]) {
        assert.equal((await fetch(`${base}/approve/${ref}`)).status, 200, ref);
        assert.equal((await fetch(`${base}/preview/${ref}`)).status, 200, ref);
        const api = await fetch(`${base}/api/drafts/${ref}`);
        assert.equal(api.status, 200, ref);
        const d = await api.json();
        assert.equal(d.folder, made.folder_name);
        assert.match(d.approvePath, /^\/approve\/[A-Za-z0-9_-]+$/);
        assert.match(d.preview.photoBlocks[0].images[0], /^\/api\/drafts\/[A-Za-z0-9_-]+\/photo\/0\/0$/);
      }
    });
  });
});

test("request changes returns memo to editable state; edit then re-approve works", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const real = deps.renderPdf;
    deps.renderPdf = async (_h, out) => {
      fs.writeFileSync(out, "%PDF-1.4 stub");
      return { pdfPath: out };
    };
    try {
      await approveDraft(made.folder_name, { signature: sigUrl(), date: "04/12/2026" });
      assert.equal(approvalStatus(made.file_path).state, "approved");
      assert.ok(fs.existsSync(signedPdfPathFor(made.file_path)));

      requestChanges(made.folder_name, { note: "Reword para 1" });
      let st = approvalStatus(made.file_path);
      assert.equal(st.state, "changes_requested");
      assert.equal(st.label, "Changes requested – edit and re-send");
      assert.equal(st.hasSignedPdf, false);
      assert.equal(st.approvedAt, null);
      assert.equal(st.note, "Reword para 1");
      assert.equal(fs.existsSync(signedPdfPathFor(made.file_path)), false);
      const archived = fs.readdirSync(path.dirname(made.file_path)).filter((f) => /_signed_superseded_.*\.pdf$/.test(f));
      assert.equal(archived.length, 1);
      assert.equal(readApproval(made.file_path).approvedBy, undefined);

      fs.appendFileSync(made.file_path, "\n<!-- edited -->\n");
      st = approvalStatus(made.file_path);
      assert.equal(st.state, "changes_edited");
      assert.match(st.label, /re-send/);

      await approveDraft(made.folder_name, { signature: sigUrl(), date: "05/12/2026" });
      assert.equal(approvalStatus(made.file_path).state, "approved");
    } finally {
      deps.renderPdf = real;
    }
  });
});

test("token link views the memo without any login; other routes stay gated", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    for (const approvePassword of ["", "signer-pw"]) {
      await withServer2({ password: "pw", approvePassword }, async (base) => {
        for (const p of [
          `/approve/${tok}`,
          `/preview/${tok}`,
          "/approve.html",
          "/approve.js",
          "/approve.css",
          "/signature-pad.mjs",
          "/pdf-viewer.mjs",
          "/vendor/pdfjs/pdf.min.mjs",
          "/vendor/pdfjs/pdf.worker.min.mjs",
        ]) {
          assert.equal((await fetch(`${base}${p}`, { redirect: "manual" })).status, 200, p);
        }
        const api = await fetch(`${base}/api/drafts/${tok}`);
        assert.equal(api.status, 200);
        const d = await api.json();
        assert.equal(d.approveAuth.required, true);
        assert.equal((await fetch(`${base}${d.preview.photoBlocks[0].images[0]}`)).status, 200);
        assert.equal((await fetch(`${base}/api/drafts/${tok}/doc-view`)).status, 200);
        // preview-pdf needs the PDF renderer; stub so auth-bypass is still checked.
        const real = deps.renderPdf;
        deps.renderPdf = async (_h, out) => {
          fs.writeFileSync(out, "%PDF-1.4 stub");
          return { pdfPath: out };
        };
        try {
          assert.equal((await fetch(`${base}/api/drafts/${tok}/preview-pdf`)).status, 200);
        } finally {
          deps.renderPdf = real;
        }

        for (const p of ["/", "/api/drafts", "/api/defaults", "/styles.css", `/approve/${encodeURIComponent(made.folder_name)}`]) {
          const r = await fetch(`${base}${p}`, { redirect: "manual" });
          assert.ok([302, 401].includes(r.status), `${p} must stay gated, got ${r.status}`);
        }
        const bogus = await fetch(
          `${base}/approve/zzzzNotARealApproveToken99`,
          { redirect: "manual" }
        );
        assert.equal(bogus.status, 302);
        assert.equal((await fetch(`${base}/api/drafts/${tok}/approve`, { method: "GET" })).status, 401);
      });
    }
  });
});

test("Approve and Request changes need the approve password; draft password/session cannot approve", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    const real = deps.renderPdf;
    deps.renderPdf = async (_h, out) => {
      fs.writeFileSync(out, "%PDF-1.4 stub");
      return { pdfPath: out };
    };
    try {
      await withServer2({ password: "author-pw", approvePassword: "signer-pw" }, async (base) => {
        const J = { "Content-Type": "application/json" };
        const post = (action, extra, headers = {}) =>
          fetch(`${base}/api/drafts/${tok}/${action}`, {
            method: "POST",
            headers: { ...J, ...headers },
            body: JSON.stringify({ signature: sigUrl(), date: "04/12/2026", ...extra }),
          });
        const author = (await loginCookie(base, "author-pw")).cookie;

        for (const action of ["approve", "request-changes"]) {
          const none = await post(action, {});
          assert.equal(none.status, 401, action);
          assert.equal((await none.json()).code, "APPROVE_PASSWORD_REQUIRED");
          const cookieOnly = await post(action, {}, { Cookie: author });
          assert.equal(cookieOnly.status, 401, `${action}: draft session must not approve`);
          const draftPw = await post(action, { approvePassword: "author-pw" }, { Cookie: author });
          assert.equal(draftPw.status, 401, `${action}: draft password must not approve`);
          assert.equal((await draftPw.json()).code, "APPROVE_PASSWORD_INVALID");
        }
        assert.equal(approvalStatus(made.file_path).state, "draft");

        const changes = await post("request-changes", { approvePassword: "signer-pw", note: "fix" });
        assert.equal(changes.status, 200);
        assert.equal(approvalStatus(made.file_path).state, "changes_requested");

        const viaHeader = await post("approve", {}, { "X-Approve-Password": "signer-pw" });
        assert.equal(viaHeader.status, 201);
        assert.equal(approvalStatus(made.file_path).state, "approved");
      });
    } finally {
      deps.renderPdf = real;
    }
  });
});

test("approve password falls back: APPROVE → DRAFT → open", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    const real = deps.renderPdf;
    deps.renderPdf = async (_h, out) => {
      fs.writeFileSync(out, "%PDF-1.4 stub");
      return { pdfPath: out };
    };
    const url = (base) => `${base}/api/drafts/${tok}/request-changes`;
    const rc = (base, body) =>
      fetch(url(base), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      await withServer2({ password: "draft-pw", approvePassword: "" }, async (base) => {
        assert.equal((await rc(base, {})).status, 401);
        assert.equal((await rc(base, { approvePassword: "nope" })).status, 401);
        assert.equal((await rc(base, { approvePassword: "draft-pw" })).status, 200);
      });
      await withServer2({ password: "", approvePassword: "signer-pw" }, async (base) => {
        assert.equal((await rc(base, {})).status, 401);
        assert.equal((await rc(base, { approvePassword: "signer-pw" })).status, 200);
      });
      await withServer2({ password: "", approvePassword: "" }, async (base) => {
        const d = await (await fetch(`${base}/api/drafts/${tok}`)).json();
        assert.equal(d.approveAuth.required, false);
        assert.equal((await rc(base, {})).status, 200);
      });
    } finally {
      deps.renderPdf = real;
    }
  });
});

test("wrong approve password attempts are throttled", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    await withServer2({ password: "", approvePassword: "signer-pw" }, async (base) => {
      const attempt = (pw) =>
        fetch(`${base}/api/drafts/${tok}/request-changes`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ approvePassword: pw }),
        });
      for (let i = 0; i < 8; i++) assert.equal((await attempt("bad")).status, 401);
      const locked = await attempt("signer-pw");
      assert.equal(locked.status, 429);
      assert.equal((await locked.json()).code, "APPROVE_PASSWORD_LOCKED");
    });
  });
});

test("email OTP gates Approve and Request changes; password fallback ignored when OTP configured", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    const real = deps.renderPdf;
    deps.renderPdf = async (_h, out) => {
      fs.writeFileSync(out, "%PDF-1.4 stub");
      return { pdfPath: out };
    };
    const mock = mockOtp();
    try {
      await withServer2(
        {
          password: "author-pw",
          approvePassword: "signer-pw",
          approveOtp: mock.opts,
        },
        async (base) => {
          const J = { "Content-Type": "application/json" };
          const api = await (await fetch(`${base}/api/drafts/${tok}`)).json();
          assert.equal(api.approveAuth.required, true);
          assert.equal(api.approveAuth.mode, "otp");
          assert.match(api.approveAuth.otpEmailHint, /a\*+@example\.test/);

          const post = (action, extra = {}) =>
            fetch(`${base}/api/drafts/${tok}/${action}`, {
              method: "POST",
              headers: J,
              body: JSON.stringify({
                signature: sigUrl(),
                date: "07/12/2026",
                ...extra,
              }),
            });

          const noCode = await post("request-changes");
          assert.equal(noCode.status, 401);
          assert.equal((await noCode.json()).code, "APPROVE_OTP_REQUIRED");

          // Password alone must not work when OTP is the primary path.
          const pwOnly = await post("request-changes", { approvePassword: "signer-pw" });
          assert.equal(pwOnly.status, 401);
          assert.equal((await pwOnly.json()).code, "APPROVE_OTP_REQUIRED");

          const send = await fetch(`${base}/api/drafts/${tok}/approve-otp/send`, {
            method: "POST",
            headers: J,
            body: "{}",
          });
          assert.equal(send.status, 200);
          assert.equal(mock.sent.length, 1);
          const code = mock.sent[0].text.match(/\b(\d{6})\b/)[1];

          const changes = await post("request-changes", { approveOtp: code, note: "fix" });
          assert.equal(changes.status, 200);
          assert.equal(approvalStatus(made.file_path).state, "changes_requested");

          // Code is single-use.
          const reuse = await post("approve", { approveOtp: code });
          assert.equal(reuse.status, 401);

          const send2 = await fetch(`${base}/api/drafts/${tok}/approve-otp/send`, {
            method: "POST",
            headers: J,
            body: "{}",
          });
          assert.equal(send2.status, 200);
          const code2 = mock.sent[1].text.match(/\b(\d{6})\b/)[1];
          const viaHeader = await fetch(`${base}/api/drafts/${tok}/approve`, {
            method: "POST",
            headers: { ...J, "X-Approve-Otp": code2 },
            body: JSON.stringify({ signature: sigUrl(), date: "07/12/2026" }),
          });
          assert.equal(viaHeader.status, 201);
          assert.equal(approvalStatus(made.file_path).state, "approved");
        }
      );
    } finally {
      deps.renderPdf = real;
    }
  });
});

test("OTP send fails clearly when SMTP/email not configured", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    await withServer2({ password: "", approvePassword: "", approveOtp: false }, async (base) => {
      const res = await fetch(`${base}/api/drafts/${tok}/approve-otp/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, "APPROVE_OTP_NOT_CONFIGURED");
    });
  });
});

test("OTP expires and wrong codes are throttled", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    let now = 1_000_000;
    const mock = mockOtp({
      ttlMs: 60_000,
      verifyLimit: 3,
      sendLimit: 2,
      windowMs: 10 * 60 * 1000,
      now: () => now,
    });
    await withServer2(
      { password: "", approvePassword: "", approveOtp: mock.opts },
      async (base) => {
        const J = { "Content-Type": "application/json" };
        const send = () =>
          fetch(`${base}/api/drafts/${tok}/approve-otp/send`, {
            method: "POST",
            headers: J,
            body: "{}",
          });
        const rc = (otp) =>
          fetch(`${base}/api/drafts/${tok}/request-changes`, {
            method: "POST",
            headers: J,
            body: JSON.stringify({ approveOtp: otp }),
          });

        assert.equal((await send()).status, 200);
        const code = mock.sent[0].text.match(/\b(\d{6})\b/)[1];

        now += 61_000;
        const expired = await rc(code);
        assert.equal(expired.status, 401);
        assert.equal((await expired.json()).code, "APPROVE_OTP_EXPIRED");

        assert.equal((await send()).status, 200);
        const code2 = mock.sent[1].text.match(/\b(\d{6})\b/)[1];
        // Expiry already counted as one verify failure; two more wrong tries hit the limit.
        for (let i = 0; i < 2; i++) {
          const bad = await rc("999999");
          assert.equal(bad.status, 401);
          assert.equal((await bad.json()).code, "APPROVE_OTP_INVALID");
        }
        const locked = await rc(code2);
        assert.equal(locked.status, 429);
        assert.equal((await locked.json()).code, "APPROVE_OTP_LOCKED");

        // Send throttle: already used 2 sends; third is locked.
        const sendLocked = await send();
        assert.equal(sendLocked.status, 429);
        assert.equal((await sendLocked.json()).code, "APPROVE_OTP_SEND_LOCKED");
      }
    );
  });
});

test("token link still opens without login when OTP is configured", async () => {
  await withTempMemoRoot(async () => {
    const made = makeDraft();
    const tok = folderToken(made.folder_name);
    const mock = mockOtp();
    await withServer2(
      { password: "pw", approvePassword: "", approveOtp: mock.opts },
      async (base) => {
        assert.equal((await fetch(`${base}/approve/${tok}`, { redirect: "manual" })).status, 200);
        const api = await (await fetch(`${base}/api/drafts/${tok}`)).json();
        assert.equal(api.approveAuth.mode, "otp");
        assert.equal(
          (
            await fetch(`${base}/api/drafts/${tok}/approve-otp/send`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: "{}",
            })
          ).status,
          200
        );
        assert.equal((await fetch(`${base}/api/drafts`, { redirect: "manual" })).status, 401);
      }
    );
  });
});

test("desktop approve CSS widens wrap and tallens the PDF viewer pane", () => {
  const css = fs.readFileSync(path.join(process.cwd(), "public/approve.css"), "utf8");
  assert.match(css, /@media \(min-width:\s*900px\)/);
  assert.match(css, /max-width:\s*min\(68rem/);
  assert.match(css, /\.pdf-preview \.pdf-viewer\s*\{[^}]*height:\s*calc\(100dvh/s);
  const viewer = fs.readFileSync(path.join(process.cwd(), "public/pdf-viewer.mjs"), "utf8");
  assert.match(viewer, /1100/);
  assert.match(viewer, /paddingLeft/);
});
