import fs from "node:fs";
import path from "node:path";
import heicConvert from "heic-convert";
import { groupPhotoRoot } from "./paths.js";

/** Top-level folder under Group_photo_backup for device/PC uploads. */
export const UPLOAD_GROUP = "Local_uploads";

/** Largest single upload accepted (bytes). */
export const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;

/** Detect the real image type from magic bytes; returns canonical extension or null. */
export function sniffImageExt(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (
    buf[0] === 0x89 &&
    buf.toString("latin1", 1, 4) === "PNG" &&
    buf[4] === 0x0d
  ) {
    return ".png";
  }
  const head6 = buf.toString("latin1", 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return ".gif";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return ".bmp";
  if (
    buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WEBP"
  ) {
    return ".webp";
  }
  const tif = buf.toString("latin1", 0, 4);
  if (tif === "II*\0" || tif === "MM\0*") return ".tif";
  return null;
}

/** HEIC/HEIF (iPhone default) detected by the ISO-BMFF `ftyp` major brand. */
export function isHeic(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf.toString("latin1", 4, 8) !== "ftyp") return false;
  return /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1|heif)/.test(
    buf.toString("latin1", 8, 12)
  );
}

/** JPEG quality for HEIC conversion (0..1); high so site photos stay sharp. */
export const HEIC_JPEG_QUALITY = 0.92;

/**
 * Convert HEIC/HEIF bytes to JPEG using heic-convert (pure JS/WASM libheif —
 * no native build, works on Windows). Word/.doc cannot embed HEIC reliably.
 */
export async function convertHeicToJpeg(buffer) {
  try {
    const out = await heicConvert({
      buffer,
      format: "JPEG",
      quality: HEIC_JPEG_QUALITY,
    });
    return Buffer.from(out);
  } catch (err) {
    throw new Error(
      `Could not convert HEIC/HEIF photo (${String(err?.message || err)}) — try exporting it as JPEG`
    );
  }
}

export function sanitizeUploadName(name) {
  const base = path.basename(String(name || "").replace(/\\/g, "/"));
  const ext = path.extname(base);
  const stem = base
    .slice(0, base.length - ext.length)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 80)
    .trim();
  return { stem: stem || "photo", ext };
}

function localDay(now) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function localTime(now) {
  return [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join("");
}

/**
 * Store an uploaded image under `<photoBackupRoot>/Local_uploads/YYYY-MM-DD/`
 * so it resolves through the same relativePath mechanism as backup photos.
 * HEIC/HEIF uploads are converted to JPEG on upload (stored as `.jpg`).
 * @returns {{ group: string, day: string, name: string, relativePath: string, size: number }}
 */
export async function saveLocalUpload({ name, buffer, now = new Date() }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error("Empty upload");
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error(
      `File too large (max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB)`
    );
  }
  let data = buffer;
  let sniffed;
  let convertedFromHeic = false;
  if (isHeic(buffer)) {
    data = await convertHeicToJpeg(buffer);
    sniffed = ".jpg";
    convertedFromHeic = true;
  } else {
    sniffed = sniffImageExt(buffer);
  }
  if (!sniffed) {
    throw new Error(
      "Not a supported image (use JPG, PNG, GIF, BMP, WebP, TIFF or HEIC/HEIF)"
    );
  }
  const { stem } = sanitizeUploadName(name);
  const finalExt = sniffed;
  const day = localDay(now);
  const dir = path.join(groupPhotoRoot(UPLOAD_GROUP), day);
  fs.mkdirSync(dir, { recursive: true });

  const prefix = localTime(now);
  let fileName = `${prefix}_${stem}${finalExt}`;
  for (let n = 2; fs.existsSync(path.join(dir, fileName)); n += 1) {
    fileName = `${prefix}_${stem}_${n}${finalExt}`;
  }
  fs.writeFileSync(path.join(dir, fileName), data, { flag: "wx" });
  return {
    group: UPLOAD_GROUP,
    day,
    name: fileName,
    relativePath: `${UPLOAD_GROUP}/${day}/${fileName}`,
    size: data.length,
    convertedFromHeic,
  };
}
