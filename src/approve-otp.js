import crypto from "node:crypto";
import nodemailer from "nodemailer";

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SEND_LIMIT = 3;
const DEFAULT_VERIFY_LIMIT = 8;
const DEFAULT_WINDOW_MS = 10 * 60 * 1000;
const CODE_DIGITS = 6;

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveApproveOtpConfig(env = process.env) {
  const host = String(env.SMTP_HOST || "").trim();
  const portRaw = String(env.SMTP_PORT || "25").trim();
  const port = Number(portRaw) || 25;
  const user = String(env.SMTP_USER || "").trim();
  const pass = String(env.SMTP_PASS || "").trim();
  const email = String(env.APPROVE_OTP_EMAIL || "").trim();
  const ttlFromSec = Number(env.APPROVE_OTP_TTL_SEC);
  const ttlMs = Math.max(
    60_000,
    Number(env.APPROVE_OTP_TTL_MS) ||
      (Number.isFinite(ttlFromSec) && ttlFromSec > 0
        ? ttlFromSec * 1000
        : 0) ||
      DEFAULT_TTL_MS
  );
  const sendLimit = Math.max(
    1,
    Number(env.APPROVE_OTP_SEND_LIMIT) || DEFAULT_SEND_LIMIT
  );
  const verifyLimit = Math.max(
    1,
    Number(env.APPROVE_OTP_VERIFY_LIMIT) || DEFAULT_VERIFY_LIMIT
  );
  const windowMs = Math.max(
    60_000,
    Number(env.APPROVE_OTP_WINDOW_MS) || DEFAULT_WINDOW_MS
  );
  const configured = Boolean(host && user && pass && email);
  return {
    configured,
    host,
    port,
    user,
    pass,
    email,
    from: user,
    ttlMs,
    sendLimit,
    verifyLimit,
    windowMs,
  };
}

/** Mask an email for UI hints: keep first char of local + full domain. */
export function maskEmail(email) {
  const s = String(email || "").trim();
  const at = s.indexOf("@");
  if (at < 1) return s ? "***" : "";
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  const shown = local.slice(0, 1);
  return `${shown}${"*".repeat(Math.max(2, local.length - 1))}@${domain}`;
}

/** @param {string} s */
function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function timingSafeEqualHex(a, b) {
  const ba = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function generateCode() {
  const max = 10 ** CODE_DIGITS;
  const n = crypto.randomInt(0, max);
  return String(n).padStart(CODE_DIGITS, "0");
}

/**
 * @param {import("express").Request} req
 */
export function clientIpKey(req) {
  return String(req.ip || req.socket?.remoteAddress || "unknown");
}

/**
 * Build a real nodemailer transport from SMTP settings.
 * @param {{ host: string, port: number, user: string, pass: string }} smtp
 */
export function createSmtpTransport(smtp) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465,
    auth: { user: smtp.user, pass: smtp.pass },
    tls: { rejectUnauthorized: false },
  });
}

/**
 * Email OTP store + send/verify for Approve / Request changes.
 *
 * Prefer OTP when SMTP + APPROVE_OTP_EMAIL are configured. Codes are single-use,
 * short-TTL, and rate-limited by IP (send and verify separately).
 *
 * @param {{
 *   email?: string,
 *   smtp?: { host: string, port?: number, user: string, pass: string },
 *   ttlMs?: number,
 *   sendLimit?: number,
 *   verifyLimit?: number,
 *   windowMs?: number,
 *   now?: () => number,
 *   sendMail?: (msg: { to: string, from: string, subject: string, text: string }) => Promise<unknown>,
 * }} [opts]
 */
export function createApproveOtp(opts = {}) {
  const fromEnv = resolveApproveOtpConfig();
  const email = String(opts.email ?? fromEnv.email).trim();
  const smtp = {
    host: String(opts.smtp?.host ?? fromEnv.host).trim(),
    port: Number(opts.smtp?.port ?? fromEnv.port) || 25,
    user: String(opts.smtp?.user ?? fromEnv.user).trim(),
    pass: String(opts.smtp?.pass ?? fromEnv.pass).trim(),
  };
  const ttlMs = Math.max(60_000, Number(opts.ttlMs ?? fromEnv.ttlMs) || DEFAULT_TTL_MS);
  const sendLimit = Math.max(
    1,
    Number(opts.sendLimit ?? fromEnv.sendLimit) || DEFAULT_SEND_LIMIT
  );
  const verifyLimit = Math.max(
    1,
    Number(opts.verifyLimit ?? fromEnv.verifyLimit) || DEFAULT_VERIFY_LIMIT
  );
  const windowMs = Math.max(
    60_000,
    Number(opts.windowMs ?? fromEnv.windowMs) || DEFAULT_WINDOW_MS
  );
  const now = opts.now || Date.now;
  const configured = Boolean(email && smtp.host && smtp.user && smtp.pass);

  /** @type {((msg: { to: string, from: string, subject: string, text: string }) => Promise<unknown>) | null} */
  let sendMail = opts.sendMail || null;
  if (!sendMail && configured) {
    const transport = createSmtpTransport(smtp);
    sendMail = (msg) => transport.sendMail(msg);
  }

  /** @type {Map<string, { codeHash: string, expiresAt: number, folder: string }>} */
  const pending = new Map();
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const sendFails = new Map();
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const verifyFails = new Map();

  /**
   * @param {Map<string, { count: number, resetAt: number }>} map
   * @param {string} key
   * @param {number} limit
   */
  function checkThrottle(map, key, limit) {
    const t = now();
    const rec = map.get(key);
    if (rec && rec.resetAt <= t) map.delete(key);
    const cur = map.get(key);
    if (cur && cur.count >= limit) return { ok: false, cur };
    return { ok: true, cur: cur || null };
  }

  /**
   * @param {Map<string, { count: number, resetAt: number }>} map
   * @param {string} key
   * @param {{ count: number, resetAt: number } | null} cur
   */
  function bumpThrottle(map, key, cur) {
    const t = now();
    const next = cur || { count: 0, resetAt: t + windowMs };
    next.count += 1;
    map.set(key, next);
  }

  function authInfo() {
    if (!configured) {
      return { required: false, mode: "none", otpEmailHint: "" };
    }
    return {
      required: true,
      mode: "otp",
      otpEmailHint: maskEmail(email),
    };
  }

  /**
   * @param {import("express").Request} req
   * @param {{ folder: string }} ctx
   */
  async function sendCode(req, ctx) {
    if (!configured || !sendMail) {
      const err = new Error(
        "Email OTP is not configured (set SMTP_* and APPROVE_OTP_EMAIL in .env)"
      );
      err.status = 503;
      err.code = "APPROVE_OTP_NOT_CONFIGURED";
      throw err;
    }
    const key = clientIpKey(req);
    const folder = String(ctx.folder || "");
    const throttle = checkThrottle(sendFails, key, sendLimit);
    if (!throttle.ok) {
      const err = new Error(
        "Too many OTP requests. Try again in a few minutes."
      );
      err.status = 429;
      err.code = "APPROVE_OTP_SEND_LOCKED";
      throw err;
    }

    const code = generateCode();
    const expiresAt = now() + ttlMs;
    pending.set(key, {
      codeHash: sha256(code),
      expiresAt,
      folder,
    });
    // Count every send attempt (including success) so flooding is limited.
    bumpThrottle(sendFails, key, throttle.cur);

    const mins = Math.round(ttlMs / 60_000);
    const subject = "Site Memo approval code";
    const text = [
      `Your Site Memo approval code is: ${code}`,
      "",
      `It expires in about ${mins} minute${mins === 1 ? "" : "s"} and can be used once.`,
      "If you did not request this, ignore the email.",
    ].join("\n");

    try {
      await sendMail({
        to: email,
        from: smtp.user,
        subject,
        text,
      });
    } catch (mailErr) {
      pending.delete(key);
      const err = new Error(
        `Failed to send OTP email: ${String(mailErr?.message || mailErr)}`
      );
      err.status = 502;
      err.code = "APPROVE_OTP_SEND_FAILED";
      throw err;
    }

    return {
      ok: true,
      otpEmailHint: maskEmail(email),
      expiresInMs: ttlMs,
    };
  }

  /**
   * Consume a valid OTP for this client. Throws on failure (with status/code).
   * @param {import("express").Request} req
   * @param {string} givenCode
   * @param {{ folder?: string }} [ctx]
   */
  function consumeCode(req, givenCode, ctx = {}) {
    if (!configured) {
      const err = new Error("Email OTP is not configured");
      err.status = 503;
      err.code = "APPROVE_OTP_NOT_CONFIGURED";
      throw err;
    }
    const key = clientIpKey(req);
    const verifyThrottle = checkThrottle(verifyFails, key, verifyLimit);
    if (!verifyThrottle.ok) {
      const err = new Error(
        "Too many wrong codes. Try again in a few minutes."
      );
      err.status = 429;
      err.code = "APPROVE_OTP_LOCKED";
      throw err;
    }

    const code = String(givenCode || "").trim();
    if (!code) {
      const err = new Error("Approval code required");
      err.status = 401;
      err.code = "APPROVE_OTP_REQUIRED";
      throw err;
    }

    const t = now();
    const rec = pending.get(key);
    if (!rec || rec.expiresAt <= t) {
      pending.delete(key);
      bumpThrottle(verifyFails, key, verifyThrottle.cur);
      const err = new Error(
        rec ? "Approval code expired. Request a new code." : "Request an approval code first."
      );
      err.status = 401;
      err.code = rec ? "APPROVE_OTP_EXPIRED" : "APPROVE_OTP_REQUIRED";
      throw err;
    }

    if (ctx.folder && rec.folder && ctx.folder !== rec.folder) {
      bumpThrottle(verifyFails, key, verifyThrottle.cur);
      const err = new Error("Approval code was issued for a different memo");
      err.status = 401;
      err.code = "APPROVE_OTP_INVALID";
      throw err;
    }

    if (!timingSafeEqualHex(sha256(code), rec.codeHash)) {
      bumpThrottle(verifyFails, key, verifyThrottle.cur);
      const err = new Error("Incorrect approval code");
      err.status = 401;
      err.code = "APPROVE_OTP_INVALID";
      throw err;
    }

    pending.delete(key);
    verifyFails.delete(key);
  }

  return {
    configured,
    email,
    ttlMs,
    authInfo,
    sendCode,
    consumeCode,
    /** @deprecated test helper */
    _pending: pending,
  };
}
