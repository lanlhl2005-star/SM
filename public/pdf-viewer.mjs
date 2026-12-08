/**
 * Phone-friendly PDF viewer: paint each page onto a canvas.
 * iOS Safari / Android Chrome leave iframe/object PDF embeds blank;
 * canvas rendering works in both.
 */
import * as pdfjs from "/vendor/pdfjs/pdf.min.mjs";

pdfjs.GlobalWorkerOptions.workerSrc = "/vendor/pdfjs/pdf.worker.min.mjs";

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

function measureWidth(el) {
  // Fit page width to the viewer content box (exclude horizontal padding).
  const cs = el.clientWidth > 0 ? getComputedStyle(el) : null;
  const padX = cs
    ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
    : 0;
  const w = (el.clientWidth || el.parentElement?.clientWidth || 0) - padX;
  if (w > 0) return w;
  // Fallback before layout: prefer near-A4 CSS width on large screens (~794px at 96dpi).
  return Math.min(Math.max(window.innerWidth - 48, 280), 1100);
}

/**
 * @param {HTMLElement} root
 * @param {string} url
 * @param {{ label?: string }} [opts]
 * @returns {Promise<{ numPages: number }>}
 */
export async function mountPdfViewer(root, url, opts = {}) {
  const label = opts.label || "PDF";
  root.classList.add("pdf-viewer");
  root.innerHTML = `<p class="pdf-viewer-status">Loading ${esc(label)}…</p>`;

  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) {
    throw new Error(`Could not load PDF (${res.status})`);
  }
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.length < 5 || String.fromCharCode(data[0], data[1], data[2], data[3]) !== "%PDF") {
    throw new Error("Response was not a PDF");
  }

  const pdf = await pdfjs.getDocument({ data }).promise;
  const pagesEl = document.createElement("div");
  pagesEl.className = "pdf-pages";
  root.innerHTML = "";
  root.appendChild(pagesEl);

  const cssWidth = measureWidth(root);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const base = page.getViewport({ scale: 1 });
    const scale = (cssWidth / base.width) * dpr;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement("canvas");
    canvas.className = "pdf-page";
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `Page ${i} of ${pdf.numPages}`);
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
    canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
    pagesEl.appendChild(canvas);

    await page.render({
      canvasContext: canvas.getContext("2d"),
      viewport,
    }).promise;
  }

  return { numPages: pdf.numPages };
}

/**
 * Mount viewer; on failure show an inline error (caller still keeps Open/Download links).
 * @param {HTMLElement | null} root
 * @param {string} url
 * @param {{ label?: string }} [opts]
 */
export async function mountPdfViewerSafe(root, url, opts = {}) {
  if (!root) return;
  try {
    return await mountPdfViewer(root, url, opts);
  } catch (err) {
    root.innerHTML = `<p class="msg error" role="alert">Could not display the PDF here: ${esc(
      err.message || err
    )}. Use <b>Open</b> or <b>Download</b> below.</p>`;
    return null;
  }
}
