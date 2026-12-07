import fs from "node:fs";

const ENTITIES = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

function decodeEntities(s) {
  return String(s)
    .replace(/&(?:amp|lt|gt|quot|nbsp|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

export function htmlToText(html) {
  return decodeEntities(
    String(html)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]*>/g, "")
  )
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

/** Read a draft `.doc`; it must still be Word-HTML (what Draft UI generates). */
export function readDocHtml(docPath) {
  const buf = fs.readFileSync(docPath);
  const head = buf.subarray(0, 4096).toString("utf8").replace(/^\uFEFF/, "");
  if (!/<html[\s>]/i.test(head) && !/<table[\s>]/i.test(head)) {
    const err = new Error(
      "This .doc was re-saved by Word as a binary file, so the preview and signed PDF cannot read it. " +
        "In Word use Save As → Web Page (Filtered), keep the .doc name, or regenerate the draft."
    );
    err.code = "DOC_NOT_HTML";
    throw err;
  }
  return buf.toString("utf8").replace(/^\uFEFF/, "");
}

const dataUriRe = /<img\b[^>]*?\bsrc=["'](data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+)["']/gi;

export function decodeDataUri(uri) {
  const m = String(uri).match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  return { mime: m[1], buffer: Buffer.from(m[2], "base64") };
}

/**
 * Pull the phone-preview fields out of a Draft UI generated `.doc` (Word-HTML).
 * Best effort: `parsed` is false when the markup was changed too much to read.
 */
export function parseSiteMemoHtml(html) {
  const meta = {};
  const pairRe =
    /<table class="MsoNormalTable routing-pair"[\s\S]*?<\/table>/g;
  for (const m of html.matchAll(pairRe)) {
    const cells = [...m[0].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((c) =>
      htmlToText(c[1])
    );
    if (cells.length >= 3 && cells[0]) meta[cells[0]] = cells[2];
  }

  const projectM = html.match(/<u>\s*Project:\s*([\s\S]*?)<\/u>/);
  const subjectM = html.match(/<u><b>\s*Subject:\s*([\s\S]*?)<\/b><\/u>/);

  const subjectEnd = subjectM ? html.indexOf("</p>", subjectM.index) + 4 : 0;
  const firstPhoto = html.indexOf('class="MsoNormalTable photo-block"');
  const closingIdx = html.indexOf("Yours faithfully,");
  const bodyEnd = [firstPhoto, closingIdx].filter((i) => i > 0).sort((a, b) => a - b)[0];
  const bodySlice =
    subjectEnd > 4 && bodyEnd > subjectEnd ? html.slice(subjectEnd, bodyEnd) : "";
  const body = [...bodySlice.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)]
    .map((m) => htmlToText(m[1]))
    .filter(Boolean);

  const starts = [];
  const startRe = /<table class="MsoNormalTable photo-block"/g;
  for (const m of html.matchAll(startRe)) starts.push(m.index);
  const blocksEnd = closingIdx > 0 ? closingIdx : html.length;
  const photoBlocks = starts.map((start, i) => {
    const seg = html.slice(start, i + 1 < starts.length ? starts[i + 1] : blocksEnd);
    const images = [...seg.matchAll(dataUriRe)].map((m) => m[1]);
    const ps = [...seg.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/g)];
    const caption = ps.length ? htmlToText(ps[ps.length - 1][1]) : "";
    return { images, caption };
  });

  const ref = [meta["Our Ref."], meta["編號"]].filter(Boolean).join("");
  const parsed = Boolean(subjectM);
  return {
    parsed,
    from: meta.From || "",
    to: meta.To || "",
    date: meta.Date || "",
    company: meta.Company || "",
    copyTo: meta["Copy to"] || "",
    ref,
    project: projectM ? htmlToText(projectM[1]) : "",
    subject: subjectM ? htmlToText(subjectM[1]) : "",
    body,
    photoBlocks,
  };
}

/**
 * Split parsed body paragraphs into Draft UI body_intro + body_items.
 * Bullets are emitted as "- …" (or "N) …"); everything before the first
 * bullet is the intro (joined with newlines).
 */
export function splitBodyParagraphs(paragraphs) {
  const paras = Array.isArray(paragraphs) ? paragraphs : [];
  const introParts = [];
  const items = [];
  let inBullets = false;
  for (const raw of paras) {
    const text = String(raw ?? "").trim();
    if (!text) continue;
    const bullet = /^[-–—]\s+([\s\S]*)$/.exec(text);
    const numbered = /^(\d+)\)\s+([\s\S]*)$/.exec(text);
    if (bullet || numbered) {
      inBullets = true;
      items.push(bullet ? bullet[1].trim() : numbered[2].trim());
      continue;
    }
    if (inBullets) {
      items.push(text);
    } else {
      introParts.push(text);
    }
  }
  return {
    body_intro: introParts.join("\n"),
    body_items: items,
  };
}
