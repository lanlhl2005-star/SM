#!/usr/bin/env node
/**
 * Tag a manually saved photo or PDF under Group_photo_backup so it shows
 * sender / date / caption in Draft UI browse and passes tag filters.
 *
 * Writes `<file>.tags.json` and updates the day folder's `tags.json` index
 * using the same helpers as `wa-backup`.
 *
 * Usage:
 *   npm run tag-media -- --file "S:\...\Group\2026-12-16\photo.jpg" --sender 85291234567 --date "2026-12-16 17:40:00" --caption "5/F pipe installation"
 *   npm run tag-media -- "Group\2026-12-16\photo.jpg" --caption "5/F pipe"
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../src/config.js";
import { mediaTypeFromExt, photoBackupRootPath } from "../src/paths.js";
import {
  buildMediaTags,
  formatSendDate,
  formatSenderNumber,
  readMediaTags,
  tagsSidecarPath,
  writeMediaTags,
} from "../src/wa-backup/tags.js";

export function printTagHelp() {
  console.log(`Site Memo — tag a manually saved photo or PDF

Usage:
  npm run tag-media -- --file <path> [options]
  npm run tag-media -- <path> [options]

Arguments / options:
  --file, -f <path>       Full path (e.g. S:\\...\\2026-12-16\\photo.jpg) or
                          relative path under PHOTO_BACKUP_ROOT
  --sender, -s <id>       Sender phone / WhatsApp id (e.g. 85291234567)
  --date, -d <datetime>   Send time in HKT, e.g. "2026-12-16 17:40:00"
                          (defaults to file mtime when omitted)
  --caption, -c <text>    Caption / message text (repeatable)
  --merge                 Append new --caption values to existing tags
  --help, -h              Show this help
`);
}

export function parseTagArgs(argv) {
  const out = {
    file: "",
    sender: undefined,
    date: undefined,
    captions: [],
    merge: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--merge") {
      out.merge = true;
    } else if (a === "--file" || a === "-f") {
      out.file = argv[++i] ?? "";
    } else if (a === "--sender" || a === "-s") {
      out.sender = argv[++i] ?? "";
    } else if (a === "--date" || a === "-d") {
      out.date = argv[++i] ?? "";
    } else if (a === "--caption" || a === "-c") {
      const val = argv[++i];
      if (val !== undefined) out.captions.push(val);
    } else if (!a.startsWith("-") && !out.file) {
      out.file = a;
    } else {
      throw new Error(`Unknown or unexpected argument: ${a}`);
    }
  }
  return out;
}

/**
 * Resolve a target media file from either an absolute/relative disk path or
 * a path relative to `photoBackupRootPath()`. Allows images and PDFs.
 */
export function resolveTargetMediaPath(fileArg, backupRoot = photoBackupRootPath()) {
  const raw = String(fileArg || "").trim();
  if (!raw) throw new Error("--file <path> is required");

  const candidates = path.isAbsolute(raw)
    ? [path.normalize(raw)]
    : [path.resolve(backupRoot, raw), path.resolve(raw)];

  const hit = candidates.find((p) => fs.existsSync(p));
  if (!hit) {
    throw new Error(`File not found: ${raw}`);
  }
  if (!fs.statSync(hit).isFile()) {
    throw new Error(`Not a file: ${hit}`);
  }
  const base = path.basename(hit);
  if (/\.tags\.json$/i.test(base) || base === "tags.json") {
    throw new Error(`Refusing to tag a tag metadata file: ${base}`);
  }
  const mediaType = mediaTypeFromExt(base);
  if (mediaType !== "image" && mediaType !== "pdf") {
    throw new Error(
      `Unsupported media type for ${base} (expected image or .pdf)`
    );
  }
  return { fullPath: hit, mediaType };
}

/**
 * Parse "YYYY-MM-DD HH:mm[:ss]" (assumed Asia/Hong_Kong +08:00) into unix sec.
 * Returns null for date-only or unparseable strings.
 */
function parseHktSendTs(sendDate) {
  const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})(?::(\d{2}))?$/.exec(
    String(sendDate || "").trim()
  );
  if (!m) return null;
  const iso = `${m[1]}T${m[2]}:${m[3] || "00"}+08:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function normalizeSendDate(rawDate, fallbackTsSec, timeZone) {
  if (rawDate !== undefined) {
    const s = String(rawDate).trim();
    const hm = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})$/.exec(s);
    if (hm) return `${hm[1]} ${hm[2]}:00`;
    return s;
  }
  return formatSendDate(fallbackTsSec, timeZone);
}

function dedupeCaptions(list) {
  const seen = new Set();
  const out = [];
  for (const c of list) {
    const t = String(c || "").trim();
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/**
 * Write or update `.tags.json` + day-folder `tags.json` for a media file.
 */
export function tagMediaFile(opts, deps = {}) {
  const backupRoot = deps.backupRoot || photoBackupRootPath();
  const timeZone =
    deps.timeZone || config.whatsappBaileys?.timezone || "Asia/Hong_Kong";

  const { fullPath, mediaType } = resolveTargetMediaPath(opts.file, backupRoot);
  const existing = readMediaTags(fullPath);
  const st = fs.statSync(fullPath);
  const mtimeSec = Math.floor(st.mtimeMs / 1000);

  const sender =
    opts.sender !== undefined
      ? formatSenderNumber(opts.sender)
      : existing?.sender || "unknown";

  const sendDate =
    opts.date !== undefined
      ? normalizeSendDate(opts.date, mtimeSec, timeZone)
      : existing?.sendDate || formatSendDate(mtimeSec, timeZone);

  const parsedTs = parseHktSendTs(sendDate);
  const sendTs =
    parsedTs !== null
      ? parsedTs
      : opts.date === undefined && existing?.sendTs != null
        ? existing.sendTs
        : null;

  const incomingCaptions = Array.isArray(opts.captions) ? opts.captions : [];
  let captions;
  if (opts.merge) {
    captions = dedupeCaptions([
      ...(Array.isArray(existing?.captions)
        ? existing.captions
        : existing?.caption
          ? [existing.caption]
          : []),
      ...incomingCaptions,
    ]);
  } else if (incomingCaptions.length > 0) {
    captions = dedupeCaptions(incomingCaptions);
  } else if (existing) {
    captions = dedupeCaptions(
      Array.isArray(existing.captions)
        ? existing.captions
        : existing.caption
          ? [existing.caption]
          : []
    );
  } else {
    captions = [];
  }

  const tags = buildMediaTags({
    sender,
    sendTs,
    sendDate,
    captions,
    mediaType,
    fileName: path.basename(fullPath),
    msgKey: existing?.msgKey ?? null,
  });

  const written = writeMediaTags(fullPath, tags);
  return {
    file: fullPath,
    sidecar: tagsSidecarPath(fullPath),
    tags: written,
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const args = parseTagArgs(process.argv.slice(2));
    if (args.help) {
      printTagHelp();
      process.exit(0);
    }
    const res = tagMediaFile(args);
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
