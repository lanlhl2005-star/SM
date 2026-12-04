import { createSignaturePad } from "/signature-pad.mjs";

const app = document.getElementById("app");
const folder = decodeURIComponent(location.pathname.replace(/^\/approve\//, "").replace(/\/$/, ""));
const apiBase = `/api/drafts/${encodeURIComponent(folder)}`;

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function todayDdMmYyyy() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

async function call(path, options) {
  const res = await fetch(path, options);
  if (res.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    throw new Error("Sign in required");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function metaRow(label, value) {
  return value ? `<dt>${esc(label)}</dt><dd>${esc(value)}</dd>` : "";
}

function previewHtml(d) {
  const p = d.preview;
  if (!p) {
    return `<section class="card"><h2>Preview unavailable</h2>
      <p class="msg error">${esc(d.previewError || "Could not read the draft.")}</p></section>`;
  }
  const photos = p.photoBlocks
    .map(
      (b) => `<figure class="photo">
        <div class="imgs">${b.images.map((u) => `<img loading="lazy" src="${esc(u)}" alt="" />`).join("")}</div>
        <figcaption>${esc(b.caption)}</figcaption></figure>`
    )
    .join("");
  return `
    <section class="card">
      <p class="subject">${esc(p.subject || d.folder)}</p>
      <dl class="meta">
        ${metaRow("From", p.from)}${metaRow("To", p.to)}${metaRow("Date", p.date)}
        ${metaRow("Company", p.company)}${metaRow("Our Ref.", p.ref)}${metaRow("Copy to", p.copyTo)}
      </dl>
      ${p.project ? `<p class="memo-ref">Project: ${esc(p.project)}</p>` : ""}
    </section>
    ${p.body.length ? `<section class="card body">${p.body.map((t) => `<p>${esc(t)}</p>`).join("")}</section>` : ""}
    ${photos ? `<section class="card"><h2>Photos (${p.photoBlocks.length})</h2>${photos}</section>` : ""}`;
}

function statusCard(d) {
  const s = d.status;
  const pdfLink = s.hasSignedPdf
    ? `<p class="msg"><a class="link" href="${apiBase}/signed-pdf" target="_blank" rel="noopener">Open signed PDF</a></p>`
    : "";
  const who =
    s.approvedAt
      ? `<p class="memo-ref">${esc(s.approvedBy)}, ${esc(s.approvedByTitle)} — ${esc(s.signedDate)}</p>`
      : "";
  const note = s.note ? `<div class="note">${esc(s.note)}</div>` : "";
  return `<section class="card">
    <span class="badge ${esc(s.state)}">${esc(s.label)}</span>
    <p class="memo-ref">${esc(d.folder)}</p>${who}${note}${pdfLink}
    <p class="msg"><a class="link" href="${apiBase}/doc-view" target="_blank" rel="noopener">Full memo layout</a></p>
  </section>`;
}

function signCard(d) {
  return `<section class="card" id="signCard">
    <h2>Sign off</h2>
    <p class="signer"><b>${esc(d.signer.name)}</b> — ${esc(d.signer.title)}</p>
    <div class="pad-wrap">
      <canvas id="sigPad" aria-label="Signature pad"></canvas>
      <div class="pad-hint" id="padHint">Sign here with finger or stylus</div>
    </div>
    <div class="pad-row">
      <span class="memo-ref" id="padState">Signature required</span>
      <button type="button" class="btn small" id="clearBtn">Clear</button>
    </div>
    <label class="field">Date (DD/MM/YYYY)
      <input id="dateInput" inputmode="numeric" autocomplete="off" value="${esc(todayDdMmYyyy())}" />
    </label>
    <label class="field">Note (optional; used with Request changes)
      <textarea id="noteInput" rows="2"></textarea>
    </label>
    <div class="actions">
      <button type="button" class="btn primary" id="approveBtn" disabled>Approve and sign</button>
      <button type="button" class="btn" id="changesBtn">Request changes</button>
    </div>
    <p class="msg" id="msg" role="status"></p>
  </section>`;
}

function bindSign(d) {
  const canvas = document.getElementById("sigPad");
  const hint = document.getElementById("padHint");
  const state = document.getElementById("padState");
  const approveBtn = document.getElementById("approveBtn");
  const changesBtn = document.getElementById("changesBtn");
  const msg = document.getElementById("msg");

  const pad = createSignaturePad(canvas, {
    onChange(hasInk) {
      hint.hidden = hasInk;
      canvas.classList.toggle("signed", hasInk);
      approveBtn.disabled = !hasInk;
      state.textContent = hasInk ? "Signature ready" : "Signature required";
    },
  });
  document.getElementById("clearBtn").addEventListener("click", () => pad.clear());

  const setMsg = (text, cls = "") => {
    msg.textContent = text;
    msg.className = `msg ${cls}`;
  };
  const send = async (action, body) => {
    approveBtn.disabled = true;
    changesBtn.disabled = true;
    try {
      await call(`${apiBase}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await load();
    } catch (err) {
      setMsg(String(err.message || err), "error");
      approveBtn.disabled = pad.isEmpty();
      changesBtn.disabled = false;
    }
  };

  approveBtn.addEventListener("click", () => {
    const signature = pad.toPngDataUrl();
    if (!signature) return setMsg("Please sign first.", "error");
    setMsg("Generating signed PDF…");
    send("approve", {
      signature,
      date: document.getElementById("dateInput").value.trim(),
      note: document.getElementById("noteInput").value,
    });
  });
  changesBtn.addEventListener("click", () => {
    setMsg("Sending…");
    send("request-changes", { note: document.getElementById("noteInput").value });
  });
}

async function load() {
  try {
    const d = await call(apiBase);
    document.title = `${d.folder} — approve`;
    const approved = d.status.state === "approved";
    app.innerHTML = statusCard(d) + previewHtml(d) + (approved ? "" : signCard(d));
    if (!approved) {
      if (d.previewError && !d.preview) {
        document.getElementById("approveBtn").title = "Preview unavailable; PDF may also fail";
      }
      bindSign(d);
    }
  } catch (err) {
    app.innerHTML = `<section class="card"><h2>Cannot open memo</h2><p class="msg error">${esc(err.message || err)}</p></section>`;
  }
}

load();
