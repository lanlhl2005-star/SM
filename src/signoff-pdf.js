import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "./config.js";
import { extractLetterheadPngFromTemplate } from "./generate-doc.js";

export const STAMP_PNG = path.join(config.root, "assets", "lap-kei-company-stamp.png");

/** Stamp PNG pixel size (assets/lap-kei-company-stamp.png). */
export const STAMP_PNG_WIDTH_PX = 634;
export const STAMP_PNG_HEIGHT_PX = 658;

/**
 * Physical print diameter of the stamp's outermost circle on A4 (mm).
 * PDF CSS uses `mm` so Chromium print-to-PDF matches the paper size.
 */
export const STAMP_OUTER_DIAMETER_MM = 17;

/**
 * Ink outer-circle diameter ÷ PNG width for assets/lap-kei-company-stamp.png
 * (634×658 RGB). Img CSS width is diameter / this so the printed circle is
 * STAMP_OUTER_DIAMETER_MM (aspect ratio kept; height:auto; no crop).
 */
export const STAMP_INK_DIAMETER_OVER_WIDTH = 602.4757256520797 / 634;

/** CSS width for the stamp img so the outer ink circle prints at 17 mm. */
export const STAMP_IMG_WIDTH_MM =
  Math.round((STAMP_OUTER_DIAMETER_MM / STAMP_INK_DIAMETER_OVER_WIDTH) * 100) / 100;

/** Same stamp width in pt (Word-HTML backup; 1 in = 25.4 mm = 72 pt). */
export const STAMP_IMG_WIDTH_PT =
  Math.round(((STAMP_IMG_WIDTH_MM * 72) / 25.4) * 100) / 100;

/** Stamp height in pt keeping the PNG aspect ratio. */
export const STAMP_IMG_HEIGHT_PT =
  Math.round(
    (STAMP_IMG_WIDTH_PT * (STAMP_PNG_HEIGHT_PX / STAMP_PNG_WIDTH_PX)) * 100
  ) / 100;

/** Signature overlay box used by the signed PDF (and Word backup). */
export const SIG_MAX_WIDTH_PT = 190;
export const SIG_MAX_HEIGHT_PT = 66;

function escapeHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function pngDataUri(buf) {
  return `data:image/png;base64,${Buffer.from(buf).toString("base64")}`;
}

/** Read PNG IHDR width/height from a data URI or raw buffer; null if unknown. */
export function pngPixelSize(dataUriOrBuf) {
  try {
    let buf;
    if (Buffer.isBuffer(dataUriOrBuf)) buf = dataUriOrBuf;
    else {
      const m = String(dataUriOrBuf || "").match(
        /^data:image\/png;base64,(.+)$/i
      );
      if (!m) return null;
      buf = Buffer.from(m[1], "base64");
    }
    if (buf.length < 24) return null;
    if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  } catch {
    return null;
  }
}

/**
 * Fit a signature into SIG_MAX_*_PT like CSS max-width/max-height on the PDF
 * overlay (96 dpi intrinsic → pt; never upscale).
 * Unknown pixel size falls back to the full max box.
 */
export function fitSignaturePt(pixelWidth, pixelHeight) {
  if (
    !Number.isFinite(pixelWidth) ||
    !Number.isFinite(pixelHeight) ||
    pixelWidth <= 0 ||
    pixelHeight <= 0
  ) {
    return { widthPt: SIG_MAX_WIDTH_PT, heightPt: SIG_MAX_HEIGHT_PT };
  }
  const intrinsicWpt = (pixelWidth * 72) / 96;
  const intrinsicHpt = (pixelHeight * 72) / 96;
  const scale = Math.min(
    1,
    SIG_MAX_WIDTH_PT / intrinsicWpt,
    SIG_MAX_HEIGHT_PT / intrinsicHpt
  );
  return {
    widthPt: Math.round(intrinsicWpt * scale * 100) / 100,
    heightPt: Math.round(intrinsicHpt * scale * 100) / 100,
  };
}

function ptToCssPx(pt) {
  return Math.max(1, Math.round((Number(pt) * 96) / 72));
}

/**
 * Stamp sits over the company line and overlaps the top of the signature; the
 * handwritten signature is above the printed name, as on the template's blank
 * lines between "Lap Kei Engineering Co., Ltd." and "KS Ho".
 * Stamp outer circle prints at STAMP_OUTER_DIAMETER_MM on A4.
 *
 * @param {{ signatureDataUri: string, stampDataUri: string, forWord?: boolean }} opts
 * `forWord: true` uses explicit pt + HTML width/height so Word matches the PDF
 * overlay sizes (Word ignores max-width/max-height and often ignores CSS mm).
 */
export function signBlockHtml({ signatureDataUri, stampDataUri, forWord = false }) {
  if (forWord) {
    const stampW = STAMP_IMG_WIDTH_PT;
    const stampH = STAMP_IMG_HEIGHT_PT;
    const px = pngPixelSize(signatureDataUri);
    const fit = fitSignaturePt(px?.width, px?.height);
    return `<div class="sm-sign-block" style="position:relative;height:84pt;margin:0;">
  <img class="sm-stamp" alt="Company stamp" src="${stampDataUri}"
    width="${ptToCssPx(stampW)}" height="${ptToCssPx(stampH)}"
    style="position:absolute;left:112pt;top:-18pt;width:${stampW}pt;height:${stampH}pt;opacity:0.85;mix-blend-mode:multiply;clip-path:circle(48% at 50% 50%);filter:contrast(1.5) brightness(1.08);"/>
  <img class="sm-signature" alt="Signature" src="${signatureDataUri}"
    width="${ptToCssPx(fit.widthPt)}" height="${ptToCssPx(fit.heightPt)}"
    style="position:absolute;left:4pt;top:6pt;width:${fit.widthPt}pt;height:${fit.heightPt}pt;"/>
</div>`;
  }
  return `<div class="sm-sign-block" style="position:relative;height:84pt;margin:0;">
  <img class="sm-stamp" alt="Company stamp" src="${stampDataUri}"
    style="position:absolute;left:112pt;top:-18pt;width:${STAMP_IMG_WIDTH_MM}mm;height:auto;opacity:0.85;mix-blend-mode:multiply;clip-path:circle(48% at 50% 50%);filter:contrast(1.5) brightness(1.08);"/>
  <img class="sm-signature" alt="Signature" src="${signatureDataUri}"
    style="position:absolute;left:4pt;top:6pt;max-width:${SIG_MAX_WIDTH_PT}pt;max-height:${SIG_MAX_HEIGHT_PT}pt;"/>
</div>`;
}

const PDF_CSS = `
<style>
  @page { size: A4; margin: 156pt 51.05pt 42.55pt 51.05pt; }
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  table#hrdftrtbl { display: none; }
  table.photo-block, .sm-sign-keep { break-inside: avoid; page-break-inside: avoid; }
</style>`;

/**
 * Insert stamp + signature + date into the Word-HTML sign-off blank area.
 * Does not strip the Word header table (needed for editable .doc backup).
 */
export function insertSignBlockIntoDocHtml(docHtml, opts) {
  const signerName = opts.signerName || config.projectLocked.signatory_name;
  const signerTitle = opts.signerTitle || config.projectLocked.signatory_title;
  let html = String(docHtml);

  const block = signBlockHtml({
    signatureDataUri: opts.signatureDataUri,
    stampDataUri: opts.stampDataUri,
    forWord: Boolean(opts.forWord),
  });
  const dateLine = `<p class="MsoNormal" style="margin:2pt 0 0 0;font-size:9pt;font-family:Calibri;">Date signed: ${escapeHtml(opts.signedDate)}</p>`;

  const yf = html.indexOf("Yours faithfully,");
  const nameIdx = yf >= 0 ? html.indexOf(`>${escapeHtml(signerName)}</p>`, yf) : -1;
  const titleIdx = nameIdx >= 0 ? html.indexOf(`>${escapeHtml(signerTitle)}</p>`, nameIdx) : -1;

  if (yf >= 0 && nameIdx >= 0 && titleIdx >= 0) {
    const keepStart = html.lastIndexOf("<p", yf);
    const nameStart = html.lastIndexOf("<p", nameIdx);
    const titleEnd = html.indexOf("</p>", titleIdx) + 4;
    let refEnd = titleEnd;
    if (/^\s*<p\b/.test(html.slice(titleEnd))) {
      refEnd = html.indexOf("</p>", titleEnd + 1) + 4;
    }
    const before = html
      .slice(keepStart, nameStart)
      .replace(/(<p class="MsoNormal"[^>]*>&nbsp;<\/p>\s*)+$/, "");
    const nameToTitle = html.slice(nameStart, titleEnd);
    const rest = html.slice(titleEnd, refEnd);
    html =
      html.slice(0, keepStart) +
      `<div class="sm-sign-keep">${before}${block}${nameToTitle}${dateLine}${rest}</div>` +
      html.slice(refEnd);
  } else {
    const tail = `<div class="sm-sign-keep">${block}
<p class="MsoNormal" style="margin:0;">${escapeHtml(signerName)}</p>
<p class="MsoNormal" style="margin:0;">${escapeHtml(signerTitle)}</p>${dateLine}</div>`;
    html = /<\/body>/i.test(html)
      ? html.replace(/<\/body>/i, `${tail}</body>`)
      : html + tail;
  }
  return html;
}

/**
 * Editable Word-HTML backup of the approved memo (stamp + signature when
 * provided). Keeps the mso-header letterhead so Word can still print it.
 * Stamp/signature use explicit pt sizes matching the signed PDF overlay
 * (Word ignores max-width/max-height and often ignores CSS mm).
 */
export function buildSignedBackupDocHtml(docHtml, opts) {
  return insertSignBlockIntoDocHtml(docHtml, { ...opts, forWord: true });
}

/** Write unlocked signed Word backup beside the draft (UTF-8 BOM). */
export function writeSignedBackupDoc(outPath, docHtml, opts) {
  const html = buildSignedBackupDocHtml(docHtml, opts);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `\uFEFF${html}`, "utf8");
  return outPath;
}

/**
 * Turn the draft's Word-HTML into print HTML with letterhead repeated on every
 * page, plus the stamp + drawn signature + signer lines in the sign-off area.
 */
export function buildSignedPdfHtml(docHtml, opts) {
  return buildSignedPdf(docHtml, opts).html;
}

/** Same as buildSignedPdfHtml, plus the letterhead data URI for the page header. */
export function buildSignedPdf(docHtml, opts) {
  let html = String(docHtml);

  let letterheadSrc = null;
  const hdr = html.match(/<table id="hrdftrtbl"[\s\S]*?<\/table>/);
  if (hdr) {
    const m = hdr[0].match(/<img\b[^>]*?\bsrc=["'](data:image\/[^"']+)["']/i);
    if (m) letterheadSrc = m[1];
    html = html.replace(hdr[0], "");
  }
  if (!letterheadSrc) letterheadSrc = pngDataUri(extractLetterheadPngFromTemplate());

  html = insertSignBlockIntoDocHtml(html, opts);
  html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${PDF_CSS}</head>`) : PDF_CSS + html;
  return { html, letterheadSrc };
}

/** Letterhead repeats on every page via Chrome's header (CSS fixed boxes do not). */
export function letterheadHeaderTemplate(letterheadSrc) {
  return `<div style="width:100%;margin:0;padding:0;text-align:center;-webkit-print-color-adjust:exact;">
<img src="${letterheadSrc}" style="width:480pt;height:auto;margin-top:16pt;"/></div>`;
}

export function findBrowser(env = process.env, platform = process.platform) {
  const explicit = env.PDF_BROWSER_PATH || env.CHROME_PATH;
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  const candidates = [];
  if (platform === "win32") {
    for (const base of [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA]) {
      if (!base) continue;
      candidates.push(
        path.join(base, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(base, "Google", "Chrome", "Application", "chrome.exe")
      );
    }
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    );
  } else {
    candidates.push(
      "/usr/local/bin/google-chrome",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge"
    );
  }
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/** Print the signed HTML to PDF with headless Edge/Chrome via puppeteer-core. */
export async function renderPdf(html, outPath, { browserPath, letterheadSrc } = {}) {
  const executablePath = browserPath || findBrowser();
  if (!executablePath) {
    const err = new Error(
      "No Edge/Chrome found for PDF rendering. Install Microsoft Edge or Google Chrome, " +
        "or set PDF_BROWSER_PATH in .env to the browser .exe."
    );
    err.code = "NO_BROWSER";
    throw err;
  }
  const { default: puppeteer } = await import("puppeteer-core");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sm-pdf-"));
  const htmlFile = path.join(tmpDir, "memo.html");
  fs.writeFileSync(htmlFile, html, "utf8");
  const args = ["--disable-gpu", "--font-render-hinting=none"];
  if (process.platform === "linux" && process.getuid?.() === 0) args.push("--no-sandbox");
  const browser = await puppeteer.launch({ executablePath, headless: true, args });
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlFile).href, { waitUntil: "load", timeout: 120000 });
    await page.evaluate(() =>
      Promise.all(
        [...document.images].map((img) =>
          img.complete ? null : new Promise((r) => (img.onload = img.onerror = r))
        )
      )
    );
    const pdf = await page.pdf({
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: letterheadHeaderTemplate(letterheadSrc || pngDataUri(extractLetterheadPngFromTemplate())),
      footerTemplate: "<span></span>",
      printBackground: true,
      timeout: 120000,
    });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmpOut = `${outPath}.tmp`;
    fs.writeFileSync(tmpOut, pdf);
    fs.renameSync(tmpOut, outPath);
    return { pdfPath: outPath, bytes: pdf.length };
  } finally {
    await browser.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
