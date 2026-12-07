import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import {
  normalizePhotoBlocks,
  readDraftInput,
  writeDraftInput,
  draftInputPathFor,
} from "./create-draft.js";
import { resolveFromName } from "./from-options.js";
import { writeSiteMemoDoc } from "./generate-doc.js";
import { formatDocSeq } from "./memo-number.js";
import {
  decodeDataUri,
  parseSiteMemoHtml,
  readDocHtml,
  splitBodyParagraphs,
} from "./memo-parse.js";
import { printDocPathFor, resolvePhotoPath } from "./paths.js";
import {
  SignoffError,
  approvalStatus,
  archiveSignedArtifacts,
  folderToken,
  readApproval,
  resolveDraftFolder,
  sha256File,
  signedBackupDocPathFor,
  signedPdfPathFor,
  writeApproval,
} from "./signoff-store.js";
import { saveLocalUpload } from "./uploads.js";

/**
 * Memo number (three-digit) for an existing Draft — never bumps SM-xxx on edit.
 */
export function memoNumberFromDraft(folder, docFile) {
  const fromFile =
    /SM-(\d{1,4})(?:R\d+)?(?:_draft_system|_print|_signed_backup)?\.doc$/i.exec(
      docFile
    );
  if (fromFile) return formatDocSeq(Number(fromFile[1]));
  const fromFolder = /^SM-(\d+)\b/i.exec(folder);
  if (fromFolder) return formatDocSeq(Number(fromFolder[1]));
  throw new SignoffError(
    "Cannot determine memo number for draft",
    400,
    "NO_MEMO_NUMBER"
  );
}

/**
 * After regenerate: archive any signed PDF / Word backup and reset approval
 * like Request changes, so the same approve/preview token shows the new .doc
 * on refresh. Pass `hashBefore` (sha of the .doc before rewrite) so status
 * becomes `changes_edited` when there was a prior approval / changes request.
 */
export function invalidateApprovalOnRegenerate(docPath, opts = {}) {
  const prev = opts.prev !== undefined ? opts.prev : readApproval(docPath);
  const pdfPath = signedPdfPathFor(docPath);
  const backupPath = signedBackupDocPathFor(docPath);
  const hadArtifacts =
    fs.existsSync(pdfPath) || fs.existsSync(backupPath);
  if (!prev && !hadArtifacts) return;

  const { supersededPdf, supersededBackupDoc } =
    archiveSignedArtifacts(docPath);

  const hashAtRequest =
    prev?.docSha256AtRequest ||
    prev?.docSha256 ||
    opts.hashBefore ||
    `pre-regenerate-${Date.now()}`;

  writeApproval(docPath, {
    version: 1,
    status: "changes_requested",
    note: String(prev?.note || "").trim().slice(0, 2000),
    changesRequestedAt:
      prev?.changesRequestedAt || new Date().toISOString(),
    requestedBy:
      prev?.requestedBy || config.projectLocked.signatory_name,
    docFile: path.basename(docPath),
    docSha256AtRequest: hashAtRequest,
    ...(supersededPdf
      ? { supersededPdf: path.basename(supersededPdf) }
      : prev?.supersededPdf
        ? { supersededPdf: prev.supersededPdf }
        : {}),
    ...(supersededBackupDoc
      ? { supersededBackupDoc: path.basename(supersededBackupDoc) }
      : prev?.supersededBackupDoc
        ? { supersededBackupDoc: prev.supersededBackupDoc }
        : {}),
  });
}

/**
 * Materialize one embedded data-URI image under Local_uploads for Draft UI edit.
 */
async function extractPhotoToUploads(dataUri, label) {
  const decoded = decodeDataUri(dataUri);
  if (!decoded) throw new Error(`Could not decode photo for ${label}`);
  const ext = decoded.mime.includes("png")
    ? ".png"
    : decoded.mime.includes("gif")
      ? ".gif"
      : decoded.mime.includes("webp")
        ? ".webp"
        : decoded.mime.includes("bmp")
          ? ".bmp"
          : ".jpg";
  const saved = await saveLocalUpload({
    name: `${label}${ext}`,
    buffer: decoded.buffer,
  });
  return {
    relativePath: saved.relativePath,
    name: saved.name,
  };
}

function photoPathsStillExist(blocks) {
  try {
    for (const b of blocks || []) {
      const rels = Array.isArray(b.images) ? b.images : b.image ? [b.image] : [];
      for (const rel of rels) resolvePhotoPath(rel);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Load an existing (Draft) memo into form-shaped fields for Draft UI editing.
 * Prefers `.draft-input.json` written on create/update; falls back to parsing
 * the Word-HTML `.doc` and extracting photos into Local_uploads.
 */
export async function loadDraftForEdit(folderRef) {
  const r = resolveDraftFolder(folderRef);
  const memo_number = memoNumberFromDraft(r.folder, r.docFile);
  const status = approvalStatus(r.docPath);
  const sidecar = readDraftInput(r.docPath);

  if (sidecar && photoPathsStillExist(sidecar.photo_blocks)) {
    return {
      folder_name: r.folder,
      folder_path: r.dir,
      file_name: r.docFile,
      file_path: r.docPath,
      memo_number,
      approve_path: `/approve/${folderToken(r.folder)}`,
      preview_path: `/preview/${folderToken(r.folder)}`,
      status,
      source: "sidecar",
      date: sidecar.date || "",
      from_name: sidecar.from_name || config.projectLocked.from_name,
      copy_to: sidecar.copy_to ?? "",
      subject: sidecar.subject || "",
      short_subject: sidecar.short_subject || "",
      body_intro: sidecar.body_intro || "",
      body_items: Array.isArray(sidecar.body_items) ? sidecar.body_items : [],
      photo_blocks: (sidecar.photo_blocks || []).map((b) => {
        const images = Array.isArray(b.images)
          ? b.images.map((rel) => ({
              relativePath: rel,
              name: path.basename(rel),
            }))
          : b.image
            ? [{ relativePath: b.image, name: path.basename(b.image) }]
            : [];
        return { images, caption: b.caption || "" };
      }),
    };
  }

  const html = readDocHtml(r.docPath);
  const parsed = parseSiteMemoHtml(html);
  if (!parsed.parsed) {
    throw new SignoffError(
      "Could not parse this Draft .doc for editing. It may have been re-saved by Word as binary — use Save As → Web Page (Filtered), or recreate the draft.",
      422,
      "DOC_NOT_EDITABLE"
    );
  }

  const { body_intro, body_items } = splitBodyParagraphs(parsed.body);
  const photo_blocks = [];
  for (let bi = 0; bi < parsed.photoBlocks.length; bi++) {
    const block = parsed.photoBlocks[bi];
    const images = [];
    for (let ii = 0; ii < block.images.length; ii++) {
      images.push(
        await extractPhotoToUploads(block.images[ii], `draft_edit_b${bi}_i${ii}`)
      );
    }
    photo_blocks.push({ images, caption: block.caption || "" });
  }

  return {
    folder_name: r.folder,
    folder_path: r.dir,
    file_name: r.docFile,
    file_path: r.docPath,
    memo_number,
    approve_path: `/approve/${folderToken(r.folder)}`,
    preview_path: `/preview/${folderToken(r.folder)}`,
    status,
    source: "parsed",
    date: parsed.date || "",
    from_name: parsed.from || config.projectLocked.from_name,
    copy_to: parsed.copyTo ?? "",
    subject: String(parsed.subject || "").trim(),
    short_subject: "",
    body_intro,
    body_items,
    photo_blocks,
  };
}

/**
 * Regenerate the editable .doc in the same (Draft) folder.
 * Keeps folder name + memo number (no SM-xxx bump, no Submitted rename).
 * Existing approve/preview token keeps working; signed PDF is invalidated
 * like Request changes when one was present.
 */
export function updateDraftMemo(folderRef, input) {
  const r = resolveDraftFolder(folderRef);
  const subject = String(input.subject || "").trim();
  if (!subject) throw new Error("subject is required");

  const memo_number = memoNumberFromDraft(r.folder, r.docFile);
  const photo_blocks = normalizePhotoBlocks(input.photo_blocks);
  const body_items =
    Array.isArray(input.body_items) && input.body_items.length
      ? input.body_items
      : [input.body_bullet_1, input.body_bullet_2].filter(
          (x) => x != null && String(x).trim() !== ""
        );

  const from_name = resolveFromName(input.from_name);
  const date = input.date || "";
  const copy_to = input.copy_to ?? "";
  const body_intro = input.body_intro || "";
  const short_subject = String(input.short_subject || "").trim();

  const hashBefore = (() => {
    try {
      return sha256File(r.docPath);
    } catch {
      return null;
    }
  })();
  const prev = readApproval(r.docPath);

  const payload = {
    date,
    memo_number,
    from_name,
    copy_to,
    subject,
    body_intro,
    body_items,
    photo_blocks,
  };

  writeSiteMemoDoc(r.docPath, payload);
  const printPath = printDocPathFor(r.docPath);
  writeSiteMemoDoc(printPath, payload);

  writeDraftInput(r.docPath, {
    date,
    memo_number,
    from_name,
    copy_to,
    subject,
    short_subject,
    body_intro,
    body_items,
    photo_blocks: photo_blocks.map((b) => ({
      images: b.images,
      caption: b.caption,
    })),
  });

  invalidateApprovalOnRegenerate(r.docPath, { hashBefore, prev });

  return {
    sequence: Number(memo_number),
    memo_number,
    folder_name: r.folder,
    folder_path: r.dir,
    file_name: r.docFile,
    file_path: r.docPath,
    print_file_name: path.basename(printPath),
    print_file_path: printPath,
    status: "Draft",
    approval: approvalStatus(r.docPath),
    approve_path: `/approve/${folderToken(r.folder)}`,
    preview_path: `/preview/${folderToken(r.folder)}`,
    photo_count: photo_blocks.length,
    updated: true,
  };
}

export { draftInputPathFor };
