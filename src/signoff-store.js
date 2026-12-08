import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

export const APPROVAL_SUFFIX = ".approval.json";
export const SIGNED_PDF_SUFFIX = "_signed.pdf";
/** Unsigned A4 preview PDF written beside the draft `.doc` (before stamp/signature). */
export const UNSIGNED_PDF_SUFFIX = "_preview_unsigned.pdf";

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

export function unsignedPdfPathFor(docPath) {
  return docPath.replace(/\.doc$/i, UNSIGNED_PDF_SUFFIX);
}

const TOKEN_RE = /^[A-Za-z0-9_-]{8,}$/;
/** Opaque approve/preview link tokens (random). Persisted under Site Memo root. */
export const APPROVE_TOKEN_INDEX = ".approve-link-tokens.json";
const OPAQUE_TOKEN_BYTES = 24;

/**
 * Legacy deterministic token (base64url of folder name). Kept only so old
 * shared links still resolve during migration.
 */
export function legacyFolderToken(folderName) {
  return Buffer.from(String(folderName), "utf8").toString("base64url");
}

function tokenIndexPath() {
  return path.join(config.siteMemoRoot, APPROVE_TOKEN_INDEX);
}

/** @returns {{ byToken: Record<string, string>, byFolder: Record<string, string> }} */
function readTokenIndex() {
  try {
    const raw = JSON.parse(fs.readFileSync(tokenIndexPath(), "utf8"));
    return {
      byToken:
        raw && typeof raw.byToken === "object" && raw.byToken ? raw.byToken : {},
      byFolder:
        raw && typeof raw.byFolder === "object" && raw.byFolder
          ? raw.byFolder
          : {},
    };
  } catch {
    return { byToken: {}, byFolder: {} };
  }
}

/** @param {{ byToken: Record<string, string>, byFolder: Record<string, string> }} idx */
function writeTokenIndex(idx) {
  const out = tokenIndexPath();
  const tmp = `${out}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(idx, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, out);
}

function draftFolderExists(name) {
  if (!name || !/\(Draft\)$/i.test(name) || /[/\\\0]/.test(name)) return false;
  try {
    return fs.statSync(path.join(config.siteMemoRoot, name)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Link-safe id for a Draft folder. New links use an unguessable random token
 * persisted in `.approve-link-tokens.json` under the Site Memo root. Only
 * [A-Za-z0-9_-], so WhatsApp never sees spaces/parentheses.
 */
export function folderToken(folderName) {
  const name = String(folderName || "").trim();
  if (!name || !/\(Draft\)$/i.test(name) || /[/\\\0]/.test(name)) {
    throw new SignoffError("Not a Draft folder", 400, "BAD_FOLDER");
  }
  const idx = readTokenIndex();
  const existing = idx.byFolder[name];
  if (existing && TOKEN_RE.test(existing) && idx.byToken[existing] === name) {
    return existing;
  }
  let token;
  do {
    token = crypto.randomBytes(OPAQUE_TOKEN_BYTES).toString("base64url");
  } while (idx.byToken[token] || token === legacyFolderToken(name));
  if (existing) delete idx.byToken[existing];
  idx.byFolder[name] = token;
  idx.byToken[token] = name;
  writeTokenIndex(idx);
  return token;
}

/**
 * Resolve an approve/preview token to a Draft folder name.
 * Prefers the opaque index; falls back to legacy base64url(folder) so old
 * shared links keep working until the memo is Submitted.
 */
export function folderFromToken(token) {
  const tok = String(token ?? "");
  if (!TOKEN_RE.test(tok)) return null;

  const idx = readTokenIndex();
  const mapped = idx.byToken[tok];
  if (
    mapped &&
    /\(Draft\)$/i.test(mapped) &&
    !mapped.includes("\uFFFD") &&
    draftFolderExists(mapped)
  ) {
    return mapped;
  }

  // Legacy: base64url of the folder name (pre-opaque-token links).
  try {
    const name = Buffer.from(tok, "base64url").toString("utf8");
    if (
      /\(Draft\)$/i.test(name) &&
      !name.includes("\uFFFD") &&
      !/[/\\\0]/.test(name) &&
      draftFolderExists(name)
    ) {
      return name;
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** Drop a folder's opaque token after rename to (Submitted). */
export function revokeFolderToken(folderName, tokenHint = "") {
  const name = String(folderName || "").trim();
  const idx = readTokenIndex();
  let changed = false;
  const tok = idx.byFolder[name] || String(tokenHint || "").trim();
  if (name && idx.byFolder[name]) {
    delete idx.byFolder[name];
    changed = true;
  }
  if (tok && idx.byToken[tok]) {
    delete idx.byToken[tok];
    changed = true;
  }
  if (changed) writeTokenIndex(idx);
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
  changes_requested: "Changes requested – edit and re-send",
  changes_edited: "Edited since changes requested – re-send for approval",
  approved: "Approved – awaiting send",
  approved_stale: "Approved, but .doc edited since – re-approve",
};

/** Derive the status shown in Draft UI from the sidecar and the current .doc. */
export function approvalStatus(docPath, record = readApproval(docPath)) {
  const pdfPath = signedPdfPathFor(docPath);
  const unsignedPdfPath = unsignedPdfPathFor(docPath);
  const base = {
    pdfPath,
    pdfFile: path.basename(pdfPath),
    unsignedPdfPath,
    unsignedPdfFile: path.basename(unsignedPdfPath),
    hasUnsignedPdf: fs.existsSync(unsignedPdfPath),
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

/**
 * `(Draft)` → `(Submitted)` folder name. Create/generate never writes Submitted;
 * this rename is for after the human has already sent the memo out.
 */
export function toSubmittedFolderName(folderName) {
  const name = String(folderName || "").trim();
  if (!name) {
    throw new SignoffError("Not a Draft folder", 400, "BAD_FOLDER");
  }
  if (/\(Submitted\)$/i.test(name) && !/\(Draft\)$/i.test(name)) {
    throw new SignoffError("Already Submitted", 409, "ALREADY_SUBMITTED");
  }
  if (!/\(Draft\)$/i.test(name)) {
    throw new SignoffError("Not a Draft folder", 400, "BAD_FOLDER");
  }
  return name.replace(/\(Draft\)$/i, "(Submitted)");
}

/**
 * Rename an existing `(Draft)` memo folder to `(Submitted)` after send-out.
 * Does not email, WhatsApp, or create files — folder rename only.
 * Opaque (and legacy) approve/preview tokens stop resolving after this rename.
 *
 * @param {string} folderRef folder name or Draft folderToken
 * @returns {{
 *   folder_name: string,
 *   folder_path: string,
 *   previous_folder_name: string,
 *   previous_token: string,
 *   status: "Submitted",
 *   token_note: string,
 * }}
 */
export function markDraftSubmitted(folderRef) {
  const raw = String(folderRef ?? "").trim();
  // Bare Submitted folder name (not a Draft token) → clear refuse.
  if (/\(Submitted\)$/i.test(raw) && !/\(Draft\)$/i.test(raw) && !TOKEN_RE.test(raw)) {
    throw new SignoffError("Already Submitted", 409, "ALREADY_SUBMITTED");
  }

  const r = resolveDraftFolder(folderRef);
  const previousToken = folderToken(r.folder);
  const newName = toSubmittedFolderName(r.folder);
  const newDir = path.join(config.siteMemoRoot, newName);

  if (fs.existsSync(newDir)) {
    throw new SignoffError(
      `Submitted folder already exists: ${newName}`,
      409,
      "TARGET_EXISTS"
    );
  }

  fs.renameSync(r.dir, newDir);
  revokeFolderToken(r.folder, previousToken);

  const newDocPath = path.join(newDir, r.docFile);
  const record = readApproval(newDocPath);
  if (record) {
    const next = { ...record };
    if (record.pdfPath || record.pdfFile) {
      next.pdfPath = signedPdfPathFor(newDocPath);
      next.pdfFile = path.basename(next.pdfPath);
    }
    writeApproval(newDocPath, next);
  }

  return {
    folder_name: newName,
    folder_path: newDir,
    previous_folder_name: r.folder,
    previous_token: previousToken,
    status: "Submitted",
    token_note:
      "Approve/preview links used the Draft folder token; they no longer resolve after rename to (Submitted).",
  };
}
