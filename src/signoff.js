import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "./config.js";
import { createApproveOtp } from "./approve-otp.js";
import {
  createApproveGate,
  resolveApproveUiPassword,
  resolveDraftUiPassword,
} from "./draft-ui-auth.js";
import { memoNumberFromDraft } from "./draft-edit.js";
import { readDraftInput } from "./create-draft.js";
import { decodeDataUri, parseSiteMemoHtml, readDocHtml } from "./memo-parse.js";
import {
  decodeSignatureDataUrl,
  parseSignedDate,
  signatureHasInk,
} from "./signature.js";
import {
  STAMP_PNG,
  buildSignedPdf,
  buildUnsignedPdf,
  pngDataUri,
  renderPdf,
} from "./signoff-pdf.js";
import {
  SignoffError,
  approvalStatus,
  folderToken,
  listDrafts,
  normalizeFolderRef,
  readApproval,
  resolveDraftFolder,
  sha256File,
  signedPdfPathFor,
  writeApproval,
} from "./signoff-store.js";

export function signer() {
  return {
    name: config.projectLocked.signatory_name,
    title: config.projectLocked.signatory_title,
  };
}

/** Test seam: swap the PDF renderer without launching a browser. */
export const deps = { renderPdf };

const inFlight = new Set();

/** Shared with KS Ho (signer). Token path: no spaces/parentheses for WhatsApp. */
export function approveUrlPath(folder) {
  return `/approve/${folderToken(folder)}`;
}

/** Read-only page for the draft's author. */
export function previewUrlPath(folder) {
  return `/preview/${folderToken(folder)}`;
}

export function draftSummary(folder) {
  const r = resolveDraftFolder(folder);
  return {
    folder: r.folder,
    docFile: r.docFile,
    docPath: r.docPath,
    approvePath: approveUrlPath(r.folder),
    previewPath: previewUrlPath(r.folder),
    token: folderToken(r.folder),
    status: approvalStatus(r.docPath),
  };
}

const previewCache = new Map();

function loadPreview(docPath) {
  const st = fs.statSync(docPath);
  const key = `${docPath}|${st.mtimeMs}|${st.size}`;
  const hit = previewCache.get(key);
  if (hit) return hit;
  const parsed = parseSiteMemoHtml(readDocHtml(docPath));
  previewCache.clear();
  previewCache.set(key, parsed);
  return parsed;
}

/** Preview JSON for the phone page (photos referenced by URL, not inlined). */
export function draftPreview(folder) {
  const r = resolveDraftFolder(folder);
  const summary = draftSummary(folder);
  let preview = null;
  let previewError = null;
  try {
    const p = loadPreview(r.docPath);
    preview = {
      ...p,
      photoBlocks: p.photoBlocks.map((b, bi) => ({
        caption: b.caption,
        images: b.images.map(
          (_, ii) =>
            `/api/drafts/${folderToken(r.folder)}/photo/${bi}/${ii}`
        ),
      })),
    };
  } catch (err) {
    previewError = String(err.message || err);
  }
  return { ...summary, signer: signer(), preview, previewError };
}

export function draftPhoto(folder, blockIdx, imageIdx) {
  const r = resolveDraftFolder(folder);
  const block = loadPreview(r.docPath).photoBlocks[blockIdx];
  const uri = block?.images[imageIdx];
  const decoded = uri ? decodeDataUri(uri) : null;
  if (!decoded) throw new SignoffError("Photo not found", 404, "NOT_FOUND");
  return decoded;
}

export function draftHtml(folder) {
  return readDocHtml(resolveDraftFolder(folder).docPath);
}

function withLock(folderRef, fn) {
  const folder = normalizeFolderRef(folderRef);
  if (inFlight.has(folder)) {
    throw new SignoffError("Another approval is in progress for this draft", 409, "BUSY");
  }
  inFlight.add(folder);
  return Promise.resolve()
    .then(fn)
    .finally(() => inFlight.delete(folder));
}

/**
 * Approve as the fixed signer: write `<doc>_signed.pdf` beside the draft .doc
 * and an `.approval.json` sidecar. The folder stays (Draft).
 */
export function approveDraft(folder, input = {}) {
  return withLock(folder, async () => {
    const r = resolveDraftFolder(folder);
    const current = approvalStatus(r.docPath);
    if (current.state === "approved") {
      throw new SignoffError("Already approved; signed PDF exists", 409, "ALREADY_APPROVED");
    }

    const signaturePng = decodeSignatureDataUrl(input.signature);
    if (!signatureHasInk(signaturePng)) {
      throw new SignoffError("Signature is required: draw it on the pad", 400, "NO_SIGNATURE");
    }
    const signedDate = parseSignedDate(input.date);
    const note = String(input.note ?? "").trim().slice(0, 2000);
    const who = signer();

    const docHtml = readDocHtml(r.docPath);
    const { html, letterheadSrc } = buildSignedPdf(docHtml, {
      signatureDataUri: pngDataUri(signaturePng),
      stampDataUri: pngDataUri(fs.readFileSync(STAMP_PNG)),
      signedDate,
      signerName: who.name,
      signerTitle: who.title,
    });

    const pdfPath = signedPdfPathFor(r.docPath);
    await deps.renderPdf(html, pdfPath, { letterheadSrc });

    const record = {
      version: 1,
      status: "approved",
      approvedBy: who.name,
      approvedByTitle: who.title,
      approvedAt: new Date().toISOString(),
      signedDate,
      note,
      docFile: r.docFile,
      docSha256: sha256File(r.docPath),
      pdfFile: path.basename(pdfPath),
      pdfPath,
    };
    writeApproval(r.docPath, record);
    return { ...draftSummary(folder), pdfPath };
  });
}

/**
 * Signer sends the memo back to its author. The memo becomes editable again
 * (`changes_requested`): any signed PDF is archived (no longer the approved
 * deliverable) and the approval record is replaced, so the author edits the
 * .doc and re-sends the same link. The signer's note is guidance only.
 */
export function requestChanges(folder, input = {}) {
  const r = resolveDraftFolder(folder);
  const current = approvalStatus(r.docPath);
  let supersededPdf = null;
  if (current.hasSignedPdf && fs.existsSync(current.pdfPath)) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    supersededPdf = current.pdfPath.replace(/_signed\.pdf$/i, `_signed_superseded_${stamp}.pdf`);
    fs.renameSync(current.pdfPath, supersededPdf);
  }
  writeApproval(r.docPath, {
    version: 1,
    status: "changes_requested",
    note: String(input.note ?? "").trim().slice(0, 2000),
    changesRequestedAt: new Date().toISOString(),
    requestedBy: signer().name,
    docFile: r.docFile,
    docSha256AtRequest: sha256File(r.docPath),
    ...(supersededPdf ? { supersededPdf: path.basename(supersededPdf) } : {}),
  });
  return draftSummary(folder);
}

export function signedPdfFile(folder) {
  const r = resolveDraftFolder(folder);
  const status = approvalStatus(r.docPath);
  if (!status.hasSignedPdf) throw new SignoffError("No signed PDF yet", 404, "NO_PDF");
  return status.pdfPath;
}

const previewPdfCache = new Map();
const previewPdfInFlight = new Map();

function previewPdfCacheKey(docPath) {
  const st = fs.statSync(docPath);
  return `${docPath}|${st.mtimeMs}|${st.size}`;
}

function previewPdfOutPath(cacheKey) {
  const hash = crypto.createHash("sha256").update(cacheKey).digest("hex").slice(0, 24);
  const dir = path.join(os.tmpdir(), "sm-preview-pdf");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${hash}.pdf`);
}

/**
 * Build (or reuse a cached) unsigned A4 PDF for the approval preview:
 * same print layout as the signed deliverable, without stamp or signature.
 */
export async function previewPdfFile(folder) {
  const r = resolveDraftFolder(folder);
  const cacheKey = previewPdfCacheKey(r.docPath);
  const hit = previewPdfCache.get(cacheKey);
  if (hit && fs.existsSync(hit)) return hit;

  const pending = previewPdfInFlight.get(cacheKey);
  if (pending) return pending;

  const job = (async () => {
    const who = signer();
    const docHtml = readDocHtml(r.docPath);
    const { html, letterheadSrc } = buildUnsignedPdf(docHtml, {
      signerName: who.name,
      signerTitle: who.title,
    });
    const outPath = previewPdfOutPath(cacheKey);
    await deps.renderPdf(html, outPath, { letterheadSrc });
    previewPdfCache.clear();
    previewPdfCache.set(cacheKey, outPath);
    return outPath;
  })().finally(() => {
    previewPdfInFlight.delete(cacheKey);
  });

  previewPdfInFlight.set(cacheKey, job);
  return job;
}

export { listDrafts };

function sendError(res, err) {
  const status = err instanceof SignoffError ? err.status : err?.code === "DOC_NOT_HTML" ? 422 : 500;
  res.status(status).json({ error: String(err.message || err), code: err.code || null });
}

/**
 * Mount after the Draft UI auth gate. Viewing a memo needs only its link token;
 * Approve / Request changes need email OTP (preferred) or the approve password
 * (see createApproveGate).
 */
export function mountSignoffRoutes(app, { staticDir, approveGate, creatorEmailSender }) {
  const gate =
    approveGate ||
    createApproveGate({
      approvePassword: resolveApproveUiPassword(),
      draftPassword: resolveDraftUiPassword(),
      otp: createApproveOtp(),
    });
  const otp = gate.otp;
  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err);
    }
  };

  const page = (_req, res) => res.sendFile(path.join(staticDir, "approve.html"));
  app.get("/approve/:folder", page);
  app.get("/preview/:folder", page);

  app.get(
    "/api/drafts",
    wrap((_req, res) => {
      res.json({
        signer: signer(),
        drafts: listDrafts().map((d) => ({
          folder: d.folder,
          docFile: d.docFile,
          approvePath: approveUrlPath(d.folder),
          previewPath: previewUrlPath(d.folder),
          token: folderToken(d.folder),
          status: d.status,
        })),
      });
    })
  );

  app.get(
    "/api/drafts/:folder",
    wrap((req, res) =>
      res.json({
        ...draftPreview(req.params.folder),
        approveAuth: {
          required: gate.required,
          mode: gate.mode || (gate.required ? "password" : "none"),
          otpEmailHint: gate.otpEmailHint || "",
        },
      })
    )
  );

  app.post(
    "/api/drafts/:folder/approve-otp/send",
    wrap(async (req, res) => {
      // Ensure the draft exists (same token rules as the approve page).
      resolveDraftFolder(req.params.folder);
      if (!otp || !otp.configured) {
        return res.status(503).json({
          error:
            "Email OTP is not configured (set SMTP_* and APPROVE_OTP_EMAIL in .env)",
          code: "APPROVE_OTP_NOT_CONFIGURED",
        });
      }
      try {
        const result = await otp.sendCode(req, {
          folder: String(req.params.folder || ""),
        });
        res.json(result);
      } catch (err) {
        return res.status(err.status || 500).json({
          error: String(err.message || err),
          code: err.code || "APPROVE_OTP_SEND_FAILED",
        });
      }
    })
  );

  app.get(
    "/api/drafts/:folder/photo/:block/:image",
    wrap((req, res) => {
      const { mime, buffer } = draftPhoto(
        req.params.folder,
        Number(req.params.block),
        Number(req.params.image)
      );
      res.type(mime).set("Cache-Control", "private, max-age=300").send(buffer);
    })
  );

  app.get(
    "/api/drafts/:folder/doc-view",
    wrap((req, res) => {
      res
        .type("html")
        .set("Content-Security-Policy", "script-src 'none'; object-src 'none'")
        .send(draftHtml(req.params.folder));
    })
  );

  app.post(
    "/api/drafts/:folder/approve",
    gate.middleware,
    wrap(async (req, res) => {
      const result = await approveDraft(req.params.folder, req.body || {});
      if (creatorEmailSender) {
        const r = resolveDraftFolder(req.params.folder);
        const sidecar = readDraftInput(r.docPath);
        const memoNumber = memoNumberFromDraft(r.folder, r.docFile);
        const warn = await creatorEmailSender.sendApprovedToCreator({
          to: sidecar?.creatorEmail || "",
          memoNumber,
          pdfPath: signedPdfPathFor(r.docPath),
        });
        if (warn) result.emailWarning = warn;
      }
      res.status(201).json(result);
    })
  );

  app.post(
    "/api/drafts/:folder/request-changes",
    gate.middleware,
    wrap(async (req, res) => {
      const body = req.body || {};
      const result = requestChanges(req.params.folder, body);
      if (creatorEmailSender) {
        const r = resolveDraftFolder(req.params.folder);
        const sidecar = readDraftInput(r.docPath);
        const memoNumber = memoNumberFromDraft(r.folder, r.docFile);
        const warn = await creatorEmailSender.sendChangesRequestedToCreator({
          to: sidecar?.creatorEmail || "",
          memoNumber,
          note: body.note,
        });
        if (warn) result.emailWarning = warn;
      }
      res.json(result);
    })
  );

  app.get(
    "/api/drafts/:folder/signed-pdf",
    wrap((req, res) => {
      const file = signedPdfFile(req.params.folder);
      res.type("application/pdf");
      res.sendFile(file, {
        headers: {
          "Content-Disposition": `inline; filename="${path.basename(file).replace(/"/g, "")}"`,
        },
      });
    })
  );

  app.get(
    "/api/drafts/:folder/preview-pdf",
    wrap(async (req, res) => {
      const file = await previewPdfFile(req.params.folder);
      const r = resolveDraftFolder(req.params.folder);
      const memo = path.basename(r.docFile, path.extname(r.docFile));
      res.type("application/pdf");
      res.set("Cache-Control", "private, max-age=60");
      res.sendFile(file, {
        headers: {
          "Content-Disposition": `inline; filename="${memo}_preview_unsigned.pdf"`,
        },
      });
    })
  );
}
