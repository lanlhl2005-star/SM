import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { resolveFromName } from "./from-options.js";
import { writeSiteMemoDoc } from "./generate-doc.js";
import {
  formatDocSeq,
  formatFolderNn,
  nextMemoSequence,
} from "./memo-number.js";
import { folderToken } from "./signoff-store.js";
import {
  draftFolderName,
  memoPrintFileName,
  memoSystemFileName,
  resolvePhotoPath,
  sanitizeShortSubject,
} from "./paths.js";

export const DRAFT_INPUT_SUFFIX = ".draft-input.json";

export function draftInputPathFor(docPath) {
  return String(docPath).replace(/\.doc$/i, DRAFT_INPUT_SUFFIX);
}

export function writeDraftInput(docPath, record) {
  const out = draftInputPathFor(docPath);
  const tmp = `${out}.tmp`;
  fs.writeFileSync(
    tmp,
    `${JSON.stringify({ version: 1, ...record }, null, 2)}\n`,
    "utf8"
  );
  fs.renameSync(tmp, out);
  return out;
}

export function readDraftInput(docPath) {
  try {
    return JSON.parse(fs.readFileSync(draftInputPathFor(docPath), "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    return null;
  }
}

/** Normalize UI/API photo_blocks into absolute paths for writeSiteMemoDoc. */
export function normalizePhotoBlocks(photoBlocksIn) {
  const list = Array.isArray(photoBlocksIn) ? photoBlocksIn : [];
  return list.map((b, i) => {
    if (!b) throw new Error(`photo_blocks[${i}] is required`);
    const rels = [];
    if (Array.isArray(b.images) && b.images.length) {
      for (const img of b.images) {
        if (!img) continue;
        if (typeof img === "string") rels.push(img);
        else if (img.relativePath) rels.push(String(img.relativePath));
      }
    } else if (b.image) {
      rels.push(String(b.image));
    }
    if (!rels.length) {
      throw new Error(
        `photo_blocks[${i}].image or photo_blocks[${i}].images[] is required`
      );
    }
    const absolutePaths = rels.map((rel) => resolvePhotoPath(rel));
    return {
      image: rels[0],
      images: rels,
      absolutePath: absolutePaths[0],
      absolutePaths,
      caption: String(b.caption ?? "").trim() || `Photo ${i + 1}`,
    };
  });
}

function todayDdMmYyyy() {
  const d = new Date();
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

/**
 * Create Draft-only Site Memo folder + dual unlocked .doc outputs:
 * - `*_draft_system.doc` — system-readable for Draft UI / approve
 * - `*_print.doc` — human-printable wet-sign copy (same Site Memo style)
 * Never writes (Submitted).
 */
export function createDraftMemo(input) {
  const subject = String(input.subject || "").trim();
  if (!subject) throw new Error("subject is required");

  const photo_blocks = normalizePhotoBlocks(input.photo_blocks);

  const seq = nextMemoSequence();
  const nn = formatFolderNn(seq);
  const seq3 = formatDocSeq(seq);
  const shortSubject = sanitizeShortSubject(input.short_subject || subject);
  const folder = draftFolderName(nn, shortSubject);

  if (/\(Submitted\)/i.test(folder)) {
    throw new Error("Refusing to create a (Submitted) folder");
  }

  const folderPath = path.join(config.siteMemoRoot, folder);
  if (fs.existsSync(folderPath)) {
    throw new Error(`Draft folder already exists: ${folder}`);
  }

  const file = memoSystemFileName(seq3);
  const filePath = path.join(folderPath, file);
  const printFile = memoPrintFileName(seq3);
  const printPath = path.join(folderPath, printFile);

  fs.mkdirSync(folderPath, { recursive: true });

  const body_items =
    Array.isArray(input.body_items) && input.body_items.length
      ? input.body_items
      : [input.body_bullet_1, input.body_bullet_2].filter(
          (x) => x != null && String(x).trim() !== ""
        );

  const date = input.date || todayDdMmYyyy();
  const from_name = resolveFromName(input.from_name);
  const copy_to = input.copy_to ?? "";
  const body_intro = input.body_intro || "";

  const payload = {
    date,
    memo_number: seq3,
    from_name,
    copy_to,
    subject,
    body_intro,
    body_items,
    photo_blocks,
  };

  writeSiteMemoDoc(filePath, payload);
  writeSiteMemoDoc(printPath, payload);

  writeDraftInput(filePath, {
    date,
    memo_number: seq3,
    from_name,
    copy_to,
    subject,
    short_subject: shortSubject,
    body_intro,
    body_items,
    photo_blocks: photo_blocks.map((b) => ({
      images: b.images,
      caption: b.caption,
    })),
  });

  return {
    sequence: seq,
    memo_number: seq3,
    folder_nn: nn,
    folder_name: folder,
    folder_path: folderPath,
    file_name: file,
    file_path: filePath,
    print_file_name: printFile,
    print_file_path: printPath,
    status: "Draft",
    approve_path: `/approve/${folderToken(folder)}`,
    preview_path: `/preview/${folderToken(folder)}`,
    photo_count: photo_blocks.length,
  };
}
