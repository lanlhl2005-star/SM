import { createSignaturePad } from "/signature-pad.mjs";

const app = document.getElementById("app");
const pathMatch = /^\/(approve|preview)\/([^/]+)\/?$/.exec(location.pathname);
const previewOnly = pathMatch?.[1] === "preview";
const folderRef = pathMatch?.[2] || "";
const apiBase = `/api/drafts/${folderRef}`;

if (previewOnly) {
  document.querySelector(".bar-title").textContent = "Site Memo preview (read-only)";
} else {
  const back = document.querySelector(".back");
  if (back) back.hidden = true;
}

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
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || res.statusText);
    err.code = data.code || "";
    throw err;
  }
  return data;
}

function passwordField(d) {
  if (!d.approveAuth?.required) return "";
  return `<label class="field">Approve password (needed to approve or request changes)
      <input id="approvePw" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" />
    </label>`;
}

function readApprovePassword(msg) {
  const el = document.getElementById("approvePw");
  if (!el) return { ok: true, value: "" };
  const value = el.value.trim();
  if (!value) {
    msg.textContent = "Enter the approve password first.";
    msg.className = "msg error";
    el.focus();
    return { ok: false, value: "" };
  }
  return { ok: true, value };
}

function onActionError(err, msg) {
  msg.textContent = String(err.message || err);
  msg.className = "msg error";
  if (/^APPROVE_PASSWORD/.test(err.code || "")) {
    const el = document.getElementById("approvePw");
    if (el) {
      el.value = "";
      el.focus();
    }
  }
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
  const guide =
    s.state === "changes_requested"
      ? `<p class="msg error">Changes requested – edit and re-send. ${
          previewOnly
            ? "Open the Draft <code>.doc</code> in Word, make the changes, then use Send for approval in Draft UI."
            : "Waiting for the author to edit the memo."
        }</p>`
      : s.state === "changes_edited"
        ? `<p class="msg">The memo was edited after changes were requested.</p>`
        : "";
  const readOnly = previewOnly
    ? `<p class="msg">Read-only preview. Only the project in charge approves, using the approval link and password.</p>`
    : "";
  return `<section class="card">
    <span class="badge ${esc(s.state)}">${esc(s.label)}</span>${guide}${readOnly}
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
    ${passwordField(d)}
    <div class="actions">
      <button type="button" class="btn primary" id="approveBtn" disabled>Approve and sign</button>
      <button type="button" class="btn" id="changesBtn">Request changes</button>
    </div>
    <p class="msg" id="msg" role="status"></p>
  </section>`;
}

function withdrawCard(d) {
  return `<section class="card" id="signCard">
    <h2>Request changes</h2>
    <p class="memo-ref">Approved. Requesting changes withdraws the signed PDF and returns the memo to the author to edit.</p>
    <label class="field">Note for the author (optional)
      <textarea id="noteInput" rows="2"></textarea>
    </label>
    ${passwordField(d)}
    <div class="actions"><button type="button" class="btn" id="changesBtn">Request changes</button></div>
    <p class="msg" id="msg" role="status"></p>
  </section>`;
}

function bindWithdraw() {
  const btn = document.getElementById("changesBtn");
  const msg = document.getElementById("msg");
  btn.addEventListener("click", async () => {
    const pw = readApprovePassword(msg);
    if (!pw.ok) return;
    if (!confirm("Withdraw the signed PDF and request changes?")) return;
    btn.disabled = true;
    msg.textContent = "Sending…";
    try {
      await call(`${apiBase}/request-changes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          note: document.getElementById("noteInput").value,
          approvePassword: pw.value,
        }),
      });
      await load();
    } catch (err) {
      onActionError(err, msg);
      btn.disabled = false;
    }
  });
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
      onActionError(err, msg);
      approveBtn.disabled = pad.isEmpty();
      changesBtn.disabled = false;
    }
  };

  approveBtn.addEventListener("click", () => {
    const signature = pad.toPngDataUrl();
    if (!signature) return setMsg("Please sign first.", "error");
    const pw = readApprovePassword(msg);
    if (!pw.ok) return;
    setMsg("Generating signed PDF…");
    send("approve", {
      approvePassword: pw.value,
      signature,
      date: document.getElementById("dateInput").value.trim(),
      note: document.getElementById("noteInput").value,
    });
  });
  changesBtn.addEventListener("click", () => {
    const pw = readApprovePassword(msg);
    if (!pw.ok) return;
    setMsg("Sending…");
    send("request-changes", {
      approvePassword: pw.value,
      note: document.getElementById("noteInput").value,
    });
  });
}

async function load() {
  try {
    const d = await call(apiBase);
    document.title = `${d.folder} — ${previewOnly ? "preview" : "approve"}`;
    const approved = d.status.state === "approved";
    let action = "";
    if (!previewOnly) action = approved ? withdrawCard(d) : signCard(d);
    app.innerHTML = statusCard(d) + previewHtml(d) + action;
    if (!previewOnly) {
      if (approved) bindWithdraw();
      else {
        if (d.previewError && !d.preview) {
          document.getElementById("approveBtn").title = "Preview unavailable; PDF may also fail";
        }
        bindSign(d);
      }
    }
  } catch (err) {
    app.innerHTML = `<section class="card"><h2>Cannot open memo</h2><p class="msg error">${esc(err.message || err)}</p></section>`;
  }
}

load();
