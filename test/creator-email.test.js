import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { config } from "../src/config.js";
import { createDraftMemo } from "../src/create-draft.js";
import { deps } from "../src/signoff.js";
import { pngDataUri } from "../src/signoff-pdf.js";
import { createApp } from "../src/server.js";
import { folderToken, signedPdfPathFor } from "../src/signoff-store.js";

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
  // Build minimal PNG chunks (mirrors signoff.test.js).
  const chunkCrc32 = (buf) => {
    let c;
    let crc = 0xffffffff;
    for (let n = 0; n < buf.length; n++) {
      c = (crc ^ buf[n]) & 0xff;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(chunkCrc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };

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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-email-"));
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

function startServer(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  }).then((server) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    return { server, base };
  });
}

function memoPayload() {
  return {
    subject: "Email delivery test chilled water notice",
    short_subject: "email delivery test",
    from_name: "Mr. Yin Chan",
    body_intro: "Refer to site inspection, please note the following.",
    body_items: ["Temporary storage at L1"],
    photo_blocks: [
      {
        images: ["site-memo/2026-11-18/IMG_chiller_plant.jpg"],
        caption: "Photo of 14/F Chiller Plant",
      },
    ],
  };
}

test("Create draft emails the editable .doc + unsigned PDF to creatorEmail (mocked transport)", async () => {
  await withTempMemoRoot(async () => {
    const sent = [];
    const smtpUser = "elv128wmk@lapkeieng.com.hk";
    const real = deps.renderPdf;
    deps.renderPdf = async (_html, out) => {
      fs.writeFileSync(out, "%PDF-1.4 unsigned-draft-email");
      return { pdfPath: out, bytes: 28 };
    };
    const { app } = createApp({
      password: "",
      approvePassword: "",
      approveOtp: false,
      creatorEmailDelivery: {
        smtp: { host: "smtp.test", port: 25, user: smtpUser, pass: "smtp-secret" },
        sendMail: async (msg) => {
          sent.push(msg);
        },
      },
    });
    const { server, base } = await startServer(app);

    try {
      const creatorEmail = "creator@example.test";
      const res = await fetch(`${base}/api/drafts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...memoPayload(), creator_email: creatorEmail }),
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.ok(body.file_path);

      assert.equal(sent.length, 1);
      assert.equal(sent[0].to, creatorEmail);
      assert.equal(sent[0].from, smtpUser);
      assert.match(sent[0].subject, new RegExp(`SM-${body.memo_number}`));
      assert.match(sent[0].subject, /unsigned PDF/i);
      assert.equal(sent[0].attachments?.length, 2);
      assert.equal(
        sent[0].attachments[0].filename,
        path.basename(body.file_path)
      );
      assert.equal(
        sent[0].attachments[1].filename,
        path.basename(body.file_path).replace(/\.doc$/i, "_preview_unsigned.pdf")
      );
      assert.equal(sent[0].attachments[1].contentType, "application/pdf");
      assert.equal(
        sent[0].attachments[1].path,
        body.file_path.replace(/\.doc$/i, "_preview_unsigned.pdf")
      );
      assert.ok(fs.existsSync(sent[0].attachments[1].path));
      assert.match(
        sent[0].text,
        /Do not manually edit the \.doc inside the Site Memo folder/i
      );
      assert.match(sent[0].text, /break the Draft UI/i);
      assert.match(sent[0].text, /Save Draft/i);
      assert.match(sent[0].text, /unsigned PDF preview/i);

      const sidecar = fs.readFileSync(
        body.file_path.replace(/\.doc$/i, ".draft-input.json"),
        "utf8"
      );
      const parsed = JSON.parse(sidecar);
      assert.equal(parsed.creatorEmail, creatorEmail);
    } finally {
      deps.renderPdf = real;
      await new Promise((r) => server.close(r));
    }
  });
});

test("Approve emails only the signed PDF to the stored creatorEmail (mocked transport)", async () => {
  await withTempMemoRoot(async () => {
    const creatorEmail = "creator@example.test";
    const made = createDraftMemo({ ...memoPayload(), creatorEmail });

    const sent = [];
    const smtpUser = "elv128wmk@lapkeieng.com.hk";
    const { app } = createApp({
      password: "",
      approvePassword: "",
      approveOtp: false,
      creatorEmailDelivery: {
        smtp: { host: "smtp.test", port: 25, user: smtpUser, pass: "smtp-secret" },
        sendMail: async (msg) => {
          sent.push(msg);
        },
      },
    });

    const { server, base } = await startServer(app);
    const real = deps.renderPdf;
    deps.renderPdf = async (_html, out) => {
      fs.writeFileSync(out, "%PDF-1.4 stub");
      return { pdfPath: out };
    };
    try {
      const sig = sigUrl({ ink: true });
      const tok = folderToken(made.folder_name);
      const res = await fetch(`${base}/api/drafts/${encodeURIComponent(tok)}/approve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ signature: sig, date: "04/12/2026" }),
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.equal(body.status.state, "approved");

      assert.equal(sent.length, 1);
      assert.equal(sent[0].to, creatorEmail);
      assert.equal(sent[0].from, smtpUser);
      assert.match(sent[0].subject, /signed PDF/);
      assert.doesNotMatch(sent[0].subject, /editable \.doc/);
      assert.match(sent[0].text, /signed PDF/);
      assert.doesNotMatch(sent[0].text, /editable \.doc/);
      assert.doesNotMatch(
        sent[0].text,
        /Do not manually edit the \.doc inside the Site Memo folder/i
      );

      const signedPdf = signedPdfPathFor(made.file_path);
      const docBase = path.basename(made.file_path);
      const pdfBase = path.basename(signedPdf);
      assert.equal(sent[0].attachments.length, 1);
      assert.equal(sent[0].attachments[0].filename, pdfBase);
      assert.equal(sent[0].attachments[0].contentType, "application/pdf");
      assert.ok(!sent[0].attachments.some((a) => a.filename === docBase));
    } finally {
      deps.renderPdf = real;
      await new Promise((r) => server.close(r));
    }
  });
});

test("Create draft returns emailWarning when SMTP is not configured (still creates)", async () => {
  await withTempMemoRoot(async () => {
    const { app } = createApp({
      password: "",
      approvePassword: "",
      approveOtp: false,
    });
    const { server, base } = await startServer(app);
    try {
      const creatorEmail = "creator@example.test";
      const res = await fetch(`${base}/api/drafts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...memoPayload(), creator_email: creatorEmail }),
      });
      assert.equal(res.status, 201);
      const body = await res.json();
      assert.ok(body.emailWarning);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test("Save Draft emails the regenerated editable .doc + unsigned PDF to stored creatorEmail (mocked transport)", async () => {
  await withTempMemoRoot(async () => {
    const creatorEmail = "creator@example.test";
    const made = createDraftMemo({ ...memoPayload(), creatorEmail });

    const sent = [];
    const smtpUser = "elv128wmk@lapkeieng.com.hk";
    const real = deps.renderPdf;
    deps.renderPdf = async (_html, out) => {
      fs.writeFileSync(out, "%PDF-1.4 unsigned-save-email");
      return { pdfPath: out, bytes: 27 };
    };
    const { app } = createApp({
      password: "",
      approvePassword: "",
      approveOtp: false,
      creatorEmailDelivery: {
        smtp: { host: "smtp.test", port: 25, user: smtpUser, pass: "smtp-secret" },
        sendMail: async (msg) => {
          sent.push(msg);
        },
      },
    });
    const { server, base } = await startServer(app);

    try {
      const tok = folderToken(made.folder_name);
      const res = await fetch(`${base}/api/drafts/${encodeURIComponent(tok)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...memoPayload(),
          subject: "Email delivery test chilled water notice — updated",
          // omit creator_email — must use stored sidecar value
        }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      const body = await res.json();
      assert.equal(body.folder_name, made.folder_name);
      assert.equal(body.memo_number, made.memo_number);
      assert.equal(body.updated, true);
      assert.ok(!body.emailWarning);

      assert.equal(sent.length, 1);
      assert.equal(sent[0].to, creatorEmail);
      assert.equal(sent[0].from, smtpUser);
      assert.match(sent[0].subject, new RegExp(`SM-${body.memo_number}`));
      assert.match(sent[0].subject, /unsigned PDF/i);
      assert.equal(sent[0].attachments?.length, 2);
      assert.equal(
        sent[0].attachments[0].filename,
        path.basename(body.file_path)
      );
      assert.equal(sent[0].attachments[0].contentType, "application/msword");
      assert.equal(
        sent[0].attachments[1].filename,
        path.basename(body.file_path).replace(/\.doc$/i, "_preview_unsigned.pdf")
      );
      assert.equal(sent[0].attachments[1].contentType, "application/pdf");
      assert.equal(
        sent[0].attachments[1].path,
        body.file_path.replace(/\.doc$/i, "_preview_unsigned.pdf")
      );
      assert.ok(fs.existsSync(sent[0].attachments[1].path));
      assert.match(
        sent[0].text,
        /Do not manually edit the \.doc inside the Site Memo folder/i
      );
      assert.match(sent[0].text, /break the Draft UI/i);
      assert.match(sent[0].text, /Save Draft/i);
      assert.match(sent[0].text, /unsigned PDF preview/i);
    } finally {
      deps.renderPdf = real;
      await new Promise((r) => server.close(r));
    }
  });
});

test("Save Draft returns emailWarning when SMTP is not configured (still updates)", async () => {
  await withTempMemoRoot(async () => {
    const creatorEmail = "creator@example.test";
    const made = createDraftMemo({ ...memoPayload(), creatorEmail });
    const { app } = createApp({
      password: "",
      approvePassword: "",
      approveOtp: false,
    });
    const { server, base } = await startServer(app);
    try {
      const tok = folderToken(made.folder_name);
      const res = await fetch(`${base}/api/drafts/${encodeURIComponent(tok)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...memoPayload(),
          subject: "Email delivery test chilled water notice — updated",
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.updated, true);
      assert.ok(body.emailWarning);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test("Request changes emails notify-only message to stored creatorEmail (mocked transport)", async () => {
  await withTempMemoRoot(async () => {
    const creatorEmail = "creator@example.test";
    const made = createDraftMemo({ ...memoPayload(), creatorEmail });

    const sent = [];
    const smtpUser = "elv128wmk@lapkeieng.com.hk";
    const { app } = createApp({
      password: "",
      approvePassword: "",
      approveOtp: false,
      creatorEmailDelivery: {
        smtp: { host: "smtp.test", port: 25, user: smtpUser, pass: "smtp-secret" },
        sendMail: async (msg) => {
          sent.push(msg);
        },
      },
    });
    const { server, base } = await startServer(app);

    try {
      const tok = folderToken(made.folder_name);
      const note = "Please fix caption on photo 1";
      const res = await fetch(
        `${base}/api/drafts/${encodeURIComponent(tok)}/request-changes`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note }),
        }
      );
      assert.equal(res.status, 200, await res.clone().text());
      const body = await res.json();
      assert.equal(body.status?.state, "changes_requested");
      assert.ok(!body.emailWarning);

      assert.equal(sent.length, 1);
      assert.equal(sent[0].to, creatorEmail);
      assert.equal(sent[0].from, smtpUser);
      assert.match(sent[0].subject, new RegExp(`SM-${made.memo_number}`));
      assert.match(sent[0].subject, /Changes requested/i);
      assert.match(sent[0].text, /edit/i);
      assert.match(sent[0].text, /resubmit|re-approval|re-approve/i);
      assert.match(sent[0].text, new RegExp(note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
      assert.doesNotMatch(
        sent[0].text,
        /Do not manually edit the \.doc inside the Site Memo folder/i
      );
      assert.ok(
        !sent[0].attachments || sent[0].attachments.length === 0,
        "request-changes email should have no attachments"
      );
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test("Request changes returns emailWarning when SMTP is not configured (still requests)", async () => {
  await withTempMemoRoot(async () => {
    const creatorEmail = "creator@example.test";
    const made = createDraftMemo({ ...memoPayload(), creatorEmail });
    const { app } = createApp({
      password: "",
      approvePassword: "",
      approveOtp: false,
    });
    const { server, base } = await startServer(app);
    try {
      const tok = folderToken(made.folder_name);
      const res = await fetch(
        `${base}/api/drafts/${encodeURIComponent(tok)}/request-changes`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ note: "Fix intro" }),
        }
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status?.state, "changes_requested");
      assert.ok(body.emailWarning);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

