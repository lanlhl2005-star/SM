import fs from "node:fs";
import path from "node:path";
import { createSmtpTransport } from "./approve-otp.js";

// Minimal “good enough” email format check for UI validation + sidecar persistence.
// (No RFC 5322 parser needed here.)
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(email) {
  const s = String(email ?? "").trim();
  if (!s) return "";
  if (!EMAIL_RE.test(s)) return "";
  return s;
}

export function isValidEmail(email) {
  return Boolean(normalizeEmail(email));
}

function resolveMemoSmtp(env = process.env) {
  const host = String(env.SMTP_HOST || "").trim();
  const port = Number(String(env.SMTP_PORT || "25").trim()) || 25;
  const user = String(env.SMTP_USER || "").trim();
  const pass = String(env.SMTP_PASS || "").trim();
  const configured = Boolean(host && user && pass);
  return { configured, host, port, user, pass, from: user };
}

/**
 * Memo-to-creator email sender:
 * - tries SMTP from env: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS
 * - tests can inject opts.sendMail(msg) to capture the final nodemailer message
 */
export function createCreatorEmailSender(opts = {}) {
  const envCfg = resolveMemoSmtp(opts.env);

  const smtp = {
    host: String(opts.smtp?.host ?? envCfg.host).trim(),
    port: Number(opts.smtp?.port ?? envCfg.port) || 25,
    user: String(opts.smtp?.user ?? envCfg.user).trim(),
    pass: String(opts.smtp?.pass ?? envCfg.pass).trim(),
  };

  // If sendMail is injected (tests), we treat the sender as “configured”
  // as long as we have a from address for nodemailer message building.
  const configured = Boolean(opts.sendMail ? smtp.user : envCfg.configured);

  /** @type {((msg: any) => Promise<unknown>) | null} */
  let sendMail = opts.sendMail || null;
  if (!sendMail && envCfg.configured) {
    const transport = createSmtpTransport(smtp);
    sendMail = (msg) => transport.sendMail(msg);
  }

  function warnHeader(kind) {
    if (kind === "draft") return "Draft email delivery not configured";
    if (kind === "changes") return "Request-changes email delivery not configured";
    return "Signed memo email delivery not configured";
  }

  async function trySend(kind, { to, memoNumber, docPath, pdfPath, note }) {
    const creatorEmail = normalizeEmail(to);
    if (!creatorEmail) {
      console.warn(`Creator email missing/invalid (${kind}; SM-${memoNumber || "?"})`);
      return "Creator email missing/invalid — memo delivery skipped.";
    }

    if (!configured || !sendMail) {
      const bits = [
        "set SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS in .env",
        opts.sendMail
          ? null
          : "or inject a mocked transport in tests",
      ].filter(Boolean);
      console.warn(`${warnHeader(kind)}: SMTP not configured (${bits.join("; ")})`);
      return `${warnHeader(kind)}: ${bits[0]}.`;
    }

    const sm = `SM-${String(memoNumber).trim()}`;

    /** @type {import("nodemailer").SendMailOptions["attachments"]} */
    let attachments;
    let subject;
    let text;

    if (kind === "draft") {
      attachments = [
        {
          filename: path.basename(docPath),
          path: docPath,
          contentType: "application/msword",
        },
      ];
      const pdfName = pdfPath ? path.basename(pdfPath) : "";
      if (pdfPath) {
        attachments.push({
          filename: pdfName,
          path: pdfPath,
          contentType: "application/pdf",
        });
      }
      subject = pdfPath
        ? `${sm} — Draft memo (editable .doc + unsigned PDF)`
        : `${sm} — Draft memo (editable .doc)`;
      text = [
        `Hi,`,
        ``,
        `Your Site Memo draft is ready: ${sm}.`,
        ``,
        `Attached:`,
        `- ${path.basename(docPath)} (editable .doc)`,
        pdfPath ? `- ${pdfName} (unsigned PDF preview)` : null,
        ``,
        `Important: Do not manually edit the .doc inside the Site Memo folder on the server/share.`,
        `Manual edits will break the Draft UI’s ability to load/edit that memo next time.`,
        `Make changes through the Draft UI (Save Draft), which regenerates the system .doc.`,
        ``,
        `— Site Memo Draft UI`,
      ]
        .filter((line) => line !== null)
        .join("\n");
    } else if (kind === "changes") {
      // Notify only — creator already has the editable .doc from Create/Save Draft.
      const noteText = String(note ?? "").trim();
      subject = `${sm} — Changes requested (please edit and resubmit)`;
      text = [
        `Hi,`,
        ``,
        `Changes were requested on your Site Memo: ${sm}.`,
        ``,
        `Please edit the draft (Draft UI or Word), then resubmit the same approve link for re-approval.`,
        noteText ? `` : null,
        noteText ? `Approver note:` : null,
        noteText || null,
        ``,
        `— Site Memo Draft UI`,
      ]
        .filter((line) => line !== null)
        .join("\n");
    } else {
      // Approve: signed PDF only (editable .doc stays on the share; Create Draft already emailed it).
      if (!pdfPath) {
        return "Email skipped: signed PDF path missing.";
      }
      attachments = [
        {
          filename: path.basename(pdfPath),
          path: pdfPath,
          contentType: "application/pdf",
        },
      ];
      subject = `${sm} — Approved memo (signed PDF)`;
      text = [
        `Hi,`,
        ``,
        `Your Site Memo is approved: ${sm}.`,
        ``,
        `Attached: ${path.basename(pdfPath)} (signed PDF)`,
        ``,
        `— Site Memo Draft UI`,
      ].join("\n");
    }

    // Attachments use `path` so nodemailer reads from disk.
    // During tests, sendMail is usually mocked so no disk I/O happens here.
    try {
      // Ensure files exist for real SMTP (helps produce clearer warnings).
      if (kind === "draft" && docPath && !fs.existsSync(docPath)) {
        return `Email skipped: memo .doc not found at ${docPath}`;
      }
      if (kind === "draft" && pdfPath && !fs.existsSync(pdfPath)) {
        return `Email skipped: unsigned PDF not found at ${pdfPath}`;
      }
      if (kind === "approved" && pdfPath && !fs.existsSync(pdfPath)) {
        return `Email skipped: signed PDF not found at ${pdfPath}`;
      }

      await sendMail({
        to: creatorEmail,
        from: smtp.user,
        subject,
        text,
        ...(attachments ? { attachments } : {}),
      });
      return null;
    } catch (err) {
      const detail = String(err?.message || err);
      console.warn(`Creator email send failed (${sm}): ${detail}`);
      return `Email send failed: ${detail}`;
    }
  }

  return {
    smtp,
    configured,
    /** @param {{ to: string, memoNumber: string, docPath: string, pdfPath?: string, folderName?: string }} */
    async sendDraftToCreator({ to, memoNumber, docPath, pdfPath }) {
      return trySend("draft", { to, memoNumber, docPath, pdfPath });
    },
    /** @param {{ to: string, memoNumber: string, pdfPath: string, docPath?: string }} */
    async sendApprovedToCreator({ to, memoNumber, pdfPath, docPath }) {
      return trySend("approved", { to, memoNumber, docPath, pdfPath });
    },
    /** @param {{ to: string, memoNumber: string, note?: string }} */
    async sendChangesRequestedToCreator({ to, memoNumber, note }) {
      return trySend("changes", { to, memoNumber, note });
    },
  };
}

