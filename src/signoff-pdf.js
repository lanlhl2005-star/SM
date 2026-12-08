import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "./config.js";
import { extractLetterheadPngFromTemplate } from "./generate-doc.js";

export const STAMP_PNG = path.join(config.root, "assets", "lap-kei-company-stamp.png");

/**
 * Physical print diameter of the stamp's outermost circle on A4 (mm).
 * PDF CSS uses `mm` so Chromium print-to-PDF matches the paper size.
 */
export const STAMP_OUTER_DIAMETER_MM = 17;

/**
 * Ink outer-circle diameter ÷ PNG width for assets/lap-kei-company-stamp.png
 * (840×807 RGB, clearer scan). Img CSS width is diameter / this so the printed
 * circle is STAMP_OUTER_DIAMETER_MM (aspect ratio kept; height:auto; no crop).
 * Diameter measured as max radius×2 of pixels with min(R,G,B) < 245 (same
 * method as the prior 634×658 asset).
 */
export const STAMP_INK_DIAMETER_OVER_WIDTH = 751.4020228878813 / 840;

/** CSS width for the stamp img so the outer ink circle prints at 17 mm. */
export const STAMP_IMG_WIDTH_MM =
  Math.round((STAMP_OUTER_DIAMETER_MM / STAMP_INK_DIAMETER_OVER_WIDTH) * 100) / 100;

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

/**
 * Stamp sits over the company line and overlaps the top of the signature; the
 * handwritten signature is above the printed name, as on the template's blank
 * lines between "Lap Kei Engineering Co., Ltd." and "KS Ho".
 * Stamp outer circle prints at STAMP_OUTER_DIAMETER_MM on A4.
 * Pass `unsigned: true` (or omit stamp/signature) for a blank sign-off block
 * that keeps the same layout space without ink.
 */
export function signBlockHtml({ signatureDataUri, stampDataUri, unsigned = false } = {}) {
  if (unsigned || !signatureDataUri || !stampDataUri) {
    return `<div class="sm-sign-block sm-sign-block-unsigned" style="position:relative;height:84pt;margin:0;"></div>`;
  }
  return `<div class="sm-sign-block" style="position:relative;height:84pt;margin:0;">
  <img class="sm-stamp" alt="Company stamp" src="${stampDataUri}"
    style="position:absolute;left:112pt;top:-18pt;width:${STAMP_IMG_WIDTH_MM}mm;height:auto;opacity:0.85;mix-blend-mode:multiply;clip-path:circle(48% at 50% 50%);filter:contrast(1.5) brightness(1.08);"/>
  <img class="sm-signature" alt="Signature" src="${signatureDataUri}"
    style="position:absolute;left:4pt;top:6pt;max-width:190pt;max-height:66pt;"/>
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
 * Turn the draft's Word-HTML into print HTML with letterhead repeated on every
 * page, plus the stamp + drawn signature + signer lines in the sign-off area.
 * Set `opts.unsigned: true` for the approval preview PDF: same layout, blank
 * sign-off (no stamp, signature, or "Date signed").
 */
export function buildSignedPdfHtml(docHtml, opts) {
  return buildSignedPdf(docHtml, opts).html;
}

/** Same as buildSignedPdfHtml, plus the letterhead data URI for the page header. */
export function buildSignedPdf(docHtml, opts = {}) {
  const unsigned = opts.unsigned === true;
  const signerName = opts.signerName || config.projectLocked.signatory_name;
  const signerTitle = opts.signerTitle || config.projectLocked.signatory_title;
  let html = String(docHtml);

  let letterheadSrc = null;
  const hdr = html.match(/<table id="hrdftrtbl"[\s\S]*?<\/table>/);
  if (hdr) {
    const m = hdr[0].match(/<img\b[^>]*?\bsrc=["'](data:image\/[^"']+)["']/i);
    if (m) letterheadSrc = m[1];
    html = html.replace(hdr[0], "");
  }
  if (!letterheadSrc) letterheadSrc = pngDataUri(extractLetterheadPngFromTemplate());

  const block = signBlockHtml({ ...opts, unsigned });
  const dateLine = unsigned
    ? ""
    : `<p class="MsoNormal" style="margin:2pt 0 0 0;font-size:9pt;font-family:Calibri;">Date signed: ${escapeHtml(opts.signedDate)}</p>`;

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

  html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${PDF_CSS}</head>`) : PDF_CSS + html;
  return { html, letterheadSrc };
}

/** Approval-preview HTML: sendable A4 layout without stamp or signature. */
export function buildUnsignedPdf(docHtml, opts = {}) {
  return buildSignedPdf(docHtml, { ...opts, unsigned: true });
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
