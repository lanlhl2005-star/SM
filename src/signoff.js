import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { decodeDataUri, parseSiteMemoHtml, readDocHtml } from "./memo-parse.js";
import {
  decodeSignatureDataUrl,
  parseSignedDate,
  signatureHasInk,
} from "./signature.js";
import { STAMP_PNG, buildSignedPdf, pngDataUri, renderPdf } from "./signoff-pdf.js";
import {
  SignoffError,
  approvalStatus,
  listDrafts,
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

export function approveUrlPath(folder) {
  return `/approve/${encodeURIComponent(folder)}`;
}

export function draftSummary(folder) {
  const r = resolveDraftFolder(folder);
  return {
    folder: r.folder,
    docFile: r.docFile,
    docPath: r.docPath,
    approvePath: approveUrlPath(r.folder),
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
            `/api/drafts/${encodeURIComponent(r.folder)}/photo/${bi}/${ii}`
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

function withLock(folder, fn) {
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

export function requestChanges(folder, input = {}) {
  const r = resolveDraftFolder(folder);
  if (approvalStatus(r.docPath).state === "approved") {
    throw new SignoffError("Already approved", 409, "ALREADY_APPROVED");
  }
  const prev = readApproval(r.docPath) || {};
  writeApproval(r.docPath, {
    ...prev,
    version: 1,
    status: "changes_requested",
    note: String(input.note ?? "").trim().slice(0, 2000),
    changesRequestedAt: new Date().toISOString(),
    requestedBy: signer().name,
    docFile: r.docFile,
  });
  return draftSummary(folder);
}

export function signedPdfFile(folder) {
  const r = resolveDraftFolder(folder);
  const status = approvalStatus(r.docPath);
  if (!status.hasSignedPdf) throw new SignoffError("No signed PDF yet", 404, "NO_PDF");
  return status.pdfPath;
}

export { listDrafts };

function sendError(res, err) {
  const status = err instanceof SignoffError ? err.status : err?.code === "DOC_NOT_HTML" ? 422 : 500;
  res.status(status).json({ error: String(err.message || err), code: err.code || null });
}

/** Mount after the Draft UI auth gate so every route needs the same password. */
export function mountSignoffRoutes(app, { staticDir }) {
  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err);
    }
  };

  app.get("/approve/:folder", (req, res) => {
    res.sendFile(path.join(staticDir, "approve.html"));
  });

  app.get(
    "/api/drafts",
    wrap((_req, res) => {
      res.json({
        signer: signer(),
        drafts: listDrafts().map((d) => ({
          folder: d.folder,
          docFile: d.docFile,
          approvePath: approveUrlPath(d.folder),
          status: d.status,
        })),
      });
    })
  );

  app.get("/api/drafts/:folder", wrap((req, res) => res.json(draftPreview(req.params.folder))));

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
    wrap(async (req, res) => {
      res.status(201).json(await approveDraft(req.params.folder, req.body || {}));
    })
  );

  app.post(
    "/api/drafts/:folder/request-changes",
    wrap((req, res) => {
      res.json(requestChanges(req.params.folder, req.body || {}));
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
}
