import fs from "node:fs";
import path from "node:path";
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

function isHeic(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf.toString("latin1", 4, 8) !== "ftyp") return false;
  return /^(heic|heix|hevc|mif1|msf1|heim|heis)/.test(
    buf.toString("latin1", 8, 12)
  );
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
 * @returns {{ group: string, day: string, name: string, relativePath: string, size: number }}
 */
export function saveLocalUpload({ name, buffer, now = new Date() }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error("Empty upload");
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new Error(
      `File too large (max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB)`
    );
  }
  if (isHeic(buffer)) {
    throw new Error(
      "HEIC/HEIF photos are not supported — choose the JPEG version (iPhone: Settings > Camera > Formats > Most Compatible)"
    );
  }
  const sniffed = sniffImageExt(buffer);
  if (!sniffed) {
    throw new Error("Not a supported image (use JPG, PNG, GIF, BMP, WebP or TIFF)");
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
  fs.writeFileSync(path.join(dir, fileName), buffer, { flag: "wx" });
  return {
    group: UPLOAD_GROUP,
    day,
    name: fileName,
    relativePath: `${UPLOAD_GROUP}/${day}/${fileName}`,
    size: buffer.length,
  };
}
