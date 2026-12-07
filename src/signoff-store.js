import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

import {
  isClassicMemoDocFile,
  memoBaseFromDocFile,
  printDocPathFor,
  signedBackupDocPathFor,
} from "./paths.js";

export { printDocPathFor, signedBackupDocPathFor };

export const APPROVAL_SUFFIX = ".approval.json";
export const SIGNED_PDF_SUFFIX = "_signed.pdf";
export const DRAFT_SYSTEM_SUFFIX = "_draft_system.doc";
export const PRINT_DOC_SUFFIX = "_print.doc";
export const SIGNED_BACKUP_SUFFIX = "_signed_backup.doc";

export class SignoffError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function sidecarPathFor(docPath) {
  return docPath.replace(/\.doc$/i, APPROVAL_SUFFIX);
}

/** Signed PDF beside the memo: always `{base}_signed.pdf` (not `_draft_system_signed`). */
export function signedPdfPathFor(docPath) {
  const dir = path.dirname(docPath);
  const base = memoBaseFromDocFile(path.basename(docPath));
  return path.join(dir, `${base}${SIGNED_PDF_SUFFIX}`);
}

/** Archive signed PDF and Word backup with a shared timestamp suffix. */
export function archiveSignedArtifacts(docPath) {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..*$/, "")
    .replace("T", "-");
  const pdfPath = signedPdfPathFor(docPath);
  const backupPath = signedBackupDocPathFor(docPath);
  let supersededPdf = null;
  let supersededBackupDoc = null;
  if (fs.existsSync(pdfPath)) {
    supersededPdf = pdfPath.replace(
      /_signed\.pdf$/i,
      `_signed_superseded_${stamp}.pdf`
    );
    fs.renameSync(pdfPath, supersededPdf);
  }
  if (fs.existsSync(backupPath)) {
    supersededBackupDoc = backupPath.replace(
      /_signed_backup\.doc$/i,
      `_signed_backup_superseded_${stamp}.doc`
    );
    fs.renameSync(backupPath, supersededBackupDoc);
  }
  return { supersededPdf, supersededBackupDoc };
}

/** Role docs that must not be treated as the Draft UI system .doc. */
export function isAuxiliaryMemoDoc(fileName) {
  const f = String(fileName || "");
  return (
    /_print\.doc$/i.test(f) ||
    /_signed_backup\.doc$/i.test(f) ||
    /^~\$/.test(f)
  );
}

export function isDraftSystemDoc(fileName) {
  return /_draft_system\.doc$/i.test(String(fileName || ""));
}

const TOKEN_RE = /^[A-Za-z0-9_-]{8,}$/;

/**
 * Link-safe id for a Draft folder: base64url of the folder name. Only [A-Za-z0-9_-],
 * so WhatsApp never sees spaces/parentheses and cannot cut the link short.
 */
export function folderToken(folderName) {
  return Buffer.from(String(folderName), "utf8").toString("base64url");
}

export function folderFromToken(token) {
  if (!TOKEN_RE.test(String(token ?? ""))) return null;
  const name = Buffer.from(String(token), "base64url").toString("utf8");
  return /\(Draft\)$/i.test(name) && !name.includes("\uFFFD") ? name : null;
}

/** Accepts a raw/decoded folder name or a folderToken(). */
export function normalizeFolderRef(ref) {
  const raw = String(ref ?? "").trim();
  return folderFromToken(raw) ?? raw;
}

/** Only (Draft) folders directly under the Site Memo root can be previewed/approved. */
export function resolveDraftFolder(folderRef) {
  const name = normalizeFolderRef(folderRef);
  if (
    !name ||
    name === "." ||
    name === ".." ||
    /[/\\\0]/.test(name) ||
    !/\(Draft\)$/i.test(name)
  ) {
    throw new SignoffError("Not a Draft folder", 400, "BAD_FOLDER");
  }
  const dir = path.join(config.siteMemoRoot, name);
  let st;
  try {
    st = fs.statSync(dir);
  } catch {
    throw new SignoffError(`Draft folder not found: ${name}`, 404, "NOT_FOUND");
  }
  if (!st.isDirectory()) throw new SignoffError("Not a Draft folder", 400, "BAD_FOLDER");

  const docs = fs
    .readdirSync(dir)
    .filter((f) => /\.doc$/i.test(f) && !isAuxiliaryMemoDoc(f))
    .sort();
  if (!docs.length) throw new SignoffError(`No .doc in ${name}`, 404, "NO_DOC");
  // Prefer classic Site_Memo_…-SM-NNN.doc; then legacy *_draft_system.doc; else any.
  const classic = docs.find((f) => isClassicMemoDocFile(f));
  const system = docs.find((f) => isDraftSystemDoc(f));
  const docFile = classic || system || docs[0];
  return { folder: name, dir, docFile, docPath: path.join(dir, docFile) };
}

export function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function readApproval(docPath) {
  try {
    return JSON.parse(fs.readFileSync(sidecarPathFor(docPath), "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    return null;
  }
}

export function writeApproval(docPath, record) {
  const out = sidecarPathFor(docPath);
  const tmp = `${out}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, out);
  return out;
}

export const STATUS_LABELS = {
  draft: "Draft – not yet approved",
  changes_requested: "Changes requested – edit and re-send",
  changes_edited: "Edited since changes requested – re-send for approval",
  approved: "Approved – awaiting send",
  approved_stale: "Approved, but .doc edited since – re-approve",
};

/** Derive the status shown in Draft UI from the sidecar and the current .doc. */
export function approvalStatus(docPath, record = readApproval(docPath)) {
  const pdfPath = signedPdfPathFor(docPath);
  const base = {
    pdfPath,
    pdfFile: path.basename(pdfPath),
    approvedBy: record?.approvedBy || null,
    approvedByTitle: record?.approvedByTitle || null,
    approvedAt: record?.approvedAt || null,
    signedDate: record?.signedDate || null,
    note: record?.note || "",
    changesRequestedAt: record?.changesRequestedAt || null,
  };
  let state = "draft";
  if (record?.status === "approved" && fs.existsSync(pdfPath)) {
    let stale = false;
    try {
      stale = Boolean(record.docSha256) && sha256File(docPath) !== record.docSha256;
    } catch {
      stale = false;
    }
    state = stale ? "approved_stale" : "approved";
  } else if (record?.status === "changes_requested") {
    state = "changes_requested";
    try {
      if (record.docSha256AtRequest && sha256File(docPath) !== record.docSha256AtRequest) {
        state = "changes_edited";
      }
    } catch {
      state = "changes_requested";
    }
  }
  return {
    ...base,
    state,
    label: STATUS_LABELS[state],
    hasSignedPdf: state === "approved" || state === "approved_stale",
    needsCreatorEdit: state === "changes_requested",
  };
}

export function listDrafts() {
  let entries = [];
  try {
    entries = fs.readdirSync(config.siteMemoRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const d of entries) {
    if (!/\(Draft\)$/i.test(d.name)) continue;
    let r;
    try {
      r = resolveDraftFolder(d.name);
    } catch {
      continue;
    }
    out.push({
      folder: r.folder,
      docFile: r.docFile,
      docPath: r.docPath,
      status: approvalStatus(r.docPath),
    });
  }
  out.sort((a, b) => b.folder.localeCompare(a.folder, undefined, { numeric: true }));
  return out;
}
