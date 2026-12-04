import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

export const APPROVAL_SUFFIX = ".approval.json";
export const SIGNED_PDF_SUFFIX = "_signed.pdf";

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

export function signedPdfPathFor(docPath) {
  return docPath.replace(/\.doc$/i, SIGNED_PDF_SUFFIX);
}

/** Only (Draft) folders directly under the Site Memo root can be previewed/approved. */
export function resolveDraftFolder(folderName) {
  const name = String(folderName ?? "").trim();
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
    .filter((f) => /\.doc$/i.test(f) && !f.startsWith("~$"))
    .sort();
  if (!docs.length) throw new SignoffError(`No .doc in ${name}`, 404, "NO_DOC");
  return { folder: name, dir, docFile: docs[0], docPath: path.join(dir, docs[0]) };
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
  changes_requested: "Changes requested",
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
  }
  return {
    ...base,
    state,
    label: STATUS_LABELS[state],
    hasSignedPdf: state === "approved" || state === "approved_stale",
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
