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

function authMode(d) {
  return d.approveAuth?.mode || (d.approveAuth?.required ? "password" : "none");
}

function authField(d) {
  const mode = authMode(d);
  if (mode === "otp") {
    const hint = d.approveAuth?.otpEmailHint
      ? `Sent to ${esc(d.approveAuth.otpEmailHint)}`
      : "Sent to the configured approver email";
    return `<div class="otp-block" id="otpBlock">
      <p class="memo-ref">${hint}. Request a code, then enter it before Approve or Request changes.</p>
      <div class="otp-row">
        <button type="button" class="btn small" id="sendOtpBtn">Send code</button>
        <span class="memo-ref" id="otpSendState"></span>
      </div>
      <label class="field">Approval code
        <input id="approveOtp" type="text" inputmode="numeric" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="8" />
      </label>
    </div>`;
  }
  if (mode === "otp_required") {
    return `<p class="msg error" id="otpRequiredBlock" role="alert">Email OTP is required but not configured on the server (set SMTP_* and APPROVE_OTP_EMAIL, then restart). Approve / Request changes are blocked.</p>`;
  }
  if (mode === "password") {
    return `<label class="field">Approve password (needed to approve or request changes)
      <input id="approvePw" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" />
    </label>`;
  }
  return "";
}

function readApproveAuth(msg) {
  if (document.getElementById("otpRequiredBlock")) {
    msg.textContent =
      "Email OTP is required but not configured on the server. Approve / Request changes are blocked.";
    msg.className = "msg error";
    return { ok: false, approveOtp: "", approvePassword: "" };
  }
  const otpEl = document.getElementById("approveOtp");
  if (otpEl) {
    const value = otpEl.value.trim();
    if (!value) {
      msg.textContent = "Enter the approval code first (tap Send code if you have not received one).";
      msg.className = "msg error";
      otpEl.focus();
      return { ok: false, approveOtp: "", approvePassword: "" };
    }
    return { ok: true, approveOtp: value, approvePassword: "" };
  }
  const el = document.getElementById("approvePw");
  if (!el) return { ok: true, approveOtp: "", approvePassword: "" };
  const value = el.value.trim();
  if (!value) {
    msg.textContent = "Enter the approve password first.";
    msg.className = "msg error";
    el.focus();
    return { ok: false, approveOtp: "", approvePassword: "" };
  }
  return { ok: true, approveOtp: "", approvePassword: value };
}

function authBody(auth) {
  const body = {};
  if (auth.approveOtp) body.approveOtp = auth.approveOtp;
  if (auth.approvePassword) body.approvePassword = auth.approvePassword;
  return body;
}

function onActionError(err, msg) {
  msg.textContent = String(err.message || err);
  msg.className = "msg error";
  if (/^APPROVE_OTP/.test(err.code || "")) {
    const el = document.getElementById("approveOtp");
    if (el) {
      el.value = "";
      el.focus();
    }
  }
  if (/^APPROVE_PASSWORD/.test(err.code || "")) {
    const el = document.getElementById("approvePw");
    if (el) {
      el.value = "";
      el.focus();
    }
  }
}

function bindOtpSend() {
  const btn = document.getElementById("sendOtpBtn");
  if (!btn) return;
  const state = document.getElementById("otpSendState");
  const msg = document.getElementById("msg");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    if (state) state.textContent = "Sending…";
    try {
      const result = await call(`${apiBase}/approve-otp/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (state) {
        state.textContent = result.otpEmailHint
          ? `Code sent to ${result.otpEmailHint}`
          : "Code sent";
      }
      if (msg) {
        msg.textContent = "Check your email for the approval code.";
        msg.className = "msg";
      }
      const otpEl = document.getElementById("approveOtp");
      if (otpEl) otpEl.focus();
    } catch (err) {
      if (state) state.textContent = "";
      if (msg) {
        msg.textContent = String(err.message || err);
        msg.className = "msg error";
      }
    } finally {
      btn.disabled = false;
    }
  });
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
  const mode = authMode(d);
  const readOnly = previewOnly
    ? `<p class="msg">Read-only preview. Only the project in charge approves, using the approval link${
        mode === "otp" ? " and email code" : mode === "password" ? " and password" : ""
      }.</p>`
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
    ${authField(d)}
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
    ${authField(d)}
    <div class="actions"><button type="button" class="btn" id="changesBtn">Request changes</button></div>
    <p class="msg" id="msg" role="status"></p>
  </section>`;
}

function bindWithdraw() {
  const btn = document.getElementById("changesBtn");
  const msg = document.getElementById("msg");
  bindOtpSend();
  btn.addEventListener("click", async () => {
    const auth = readApproveAuth(msg);
    if (!auth.ok) return;
    if (!confirm("Withdraw the signed PDF and request changes?")) return;
    btn.disabled = true;
    msg.textContent = "Sending…";
    try {
      const data = await call(`${apiBase}/request-changes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          note: document.getElementById("noteInput").value,
          ...authBody(auth),
        }),
      });
      await load();
      if (data?.emailWarning) {
        const warn = document.getElementById("msg");
        if (warn) {
          warn.textContent = data.emailWarning;
          warn.className = "msg warn";
        }
      }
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
  bindOtpSend();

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
      const data = await call(`${apiBase}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      await load();
      if (data?.emailWarning) {
        const warn = document.getElementById("msg");
        if (warn) {
          warn.textContent = data.emailWarning;
          warn.className = "msg warn";
        }
      }
    } catch (err) {
      onActionError(err, msg);
      approveBtn.disabled = pad.isEmpty();
      changesBtn.disabled = false;
    }
  };

  approveBtn.addEventListener("click", () => {
    const signature = pad.toPngDataUrl();
    if (!signature) return setMsg("Please sign first.", "error");
    const auth = readApproveAuth(msg);
    if (!auth.ok) return;
    setMsg("Generating signed PDF…");
    send("approve", {
      ...authBody(auth),
      signature,
      date: document.getElementById("dateInput").value.trim(),
      note: document.getElementById("noteInput").value,
    });
  });
  changesBtn.addEventListener("click", () => {
    const auth = readApproveAuth(msg);
    if (!auth.ok) return;
    setMsg("Sending…");
    send("request-changes", {
      ...authBody(auth),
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
