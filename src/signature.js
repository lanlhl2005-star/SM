import zlib from "node:zlib";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_SIGNATURE_BYTES = 1024 * 1024;
const MIN_INK_BYTES = 24;

/** Decode `data:image/png;base64,...` from the signature canvas. */
export function decodeSignatureDataUrl(dataUrl) {
  const m = String(dataUrl || "").match(
    /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/
  );
  if (!m) throw new Error("Signature must be a PNG data URL from the signature pad");
  const buf = Buffer.from(m[1], "base64");
  if (buf.length > MAX_SIGNATURE_BYTES) throw new Error("Signature image is too large");
  if (buf.length < 67 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("Signature is not a valid PNG");
  }
  return buf;
}

/**
 * True when the PNG has drawn pixels. The pad draws strokes on a transparent
 * canvas, so a blank pad inflates to all-zero scanlines (PNG filters keep zeros
 * zero); any ink leaves non-zero bytes. Filter-type bytes are skipped.
 */
export function signatureHasInk(png) {
  let pos = 8;
  let width = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (pos + 8 <= png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString("latin1", pos + 4, pos + 8);
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (!width || !idat.length) return false;
  if (bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 4)) {
    // Unexpected encoding (not from a browser canvas): accept if non-trivial.
    return png.length > 400;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = 1 + width * (colorType === 6 ? 4 : 2);
  let nonZero = 0;
  for (let row = 0; row * stride < raw.length; row++) {
    const start = row * stride + 1;
    const end = Math.min(raw.length, (row + 1) * stride);
    for (let i = start; i < end; i++) {
      if (raw[i] !== 0 && ++nonZero >= MIN_INK_BYTES) return true;
    }
  }
  return false;
}

export function parseSignedDate(input, now = new Date()) {
  const s = String(input ?? "").trim();
  if (!s) return formatDdMmYyyy(now);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) throw new Error("Date must be DD/MM/YYYY");
  const [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) {
    throw new Error("Date is not a real calendar date");
  }
  return formatDdMmYyyy(dt);
}

export function formatDdMmYyyy(d) {
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${d.getFullYear()}`;
}
