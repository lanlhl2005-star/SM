import crypto from "node:crypto";
import { folderFromToken } from "./signoff-store.js";

/** Bumped from sm_draft_auth so old tunnel/localhost cookies cannot skip /login. */
export const COOKIE_NAME = "sm_draft_auth_v2";
export const LOGIN_PATH = "/login";
export const LOGOUT_PATH = "/logout";
export const AUTH_STATUS_PATH = "/api/auth-status";

/** HMAC salt version — changing this invalidates every prior session token. */
const SESSION_HMAC_SALT = "site-memo-draft-ui-v2";

/** Default session cookie Max-Age (12 hours). Override with DRAFT_UI_SESSION_TTL_SEC. */
export const DEFAULT_SESSION_TTL_SEC = 12 * 60 * 60;
const LOGIN_FAIL_LIMIT = 8;
const LOGIN_FAIL_WINDOW_MS = 10 * 60 * 1000;

/**
 * Password for Draft UI gate. Prefer DRAFT_UI_PASSWORD; UI_PASSWORD is an alias.
 * Blank/whitespace DRAFT_UI_PASSWORD falls through to UI_PASSWORD (so an empty
 * placeholder line in .env cannot disable a real UI_PASSWORD value).
 * Both empty / unset → no gate (local open access).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDraftUiPassword(env = process.env) {
  const primary = env.DRAFT_UI_PASSWORD;
  if (primary !== undefined && String(primary).trim() !== "") {
    return String(primary).trim();
  }
  const alias = env.UI_PASSWORD;
  if (alias !== undefined && String(alias).trim() !== "") {
    return String(alias).trim();
  }
  return "";
}

/**
 * Session cookie Max-Age in seconds. Default 12h (was 7d).
 * Env: DRAFT_UI_SESSION_TTL_SEC (min 300 / 5 min, max 7 days).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number}
 */
export function resolveSessionTtlSec(env = process.env) {
  const raw = Number(env.DRAFT_UI_SESSION_TTL_SEC);
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(7 * 24 * 60 * 60, Math.max(300, Math.floor(raw)));
  }
  return DEFAULT_SESSION_TTL_SEC;
}

/**
 * Optional distinct password for the Approve / Request changes actions.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveApproveUiPassword(env = process.env) {
  const v = env.APPROVE_UI_PASSWORD;
  return v !== undefined && String(v).trim() !== "" ? String(v).trim() : "";
}

/**
 * Password the signer must type to Approve / Request changes:
 * APPROVE_UI_PASSWORD if set, else the Draft UI password, else none (open, dev).
 * Viewing the approve page never needs it.
 * @param {{ approvePassword?: string, draftPassword?: string }} [opts]
 * @returns {{ secret: string, source: "approve" | "draft" | "none" }}
 */
export function resolveApproveActionPassword(opts = {}) {
  const approve = String(opts.approvePassword ?? "").trim();
  if (approve) return { secret: approve, source: "approve" };
  const draft = String(opts.draftPassword ?? "").trim();
  if (draft) return { secret: draft, source: "draft" };
  return { secret: "", source: "none" };
}

const TOKEN_SEGMENT = /^[A-Za-z0-9_-]+$/;

const APPROVE_VIEW_STATIC = new Set([
  "/approve.html",
  "/approve.css",
  "/approve.js",
  "/signature-pad.mjs",
  "/pdf-viewer.mjs",
  "/favicon.ico",
]);

/**
 * GET-only paths reachable with just the link token (no Draft UI login):
 * the approve/preview page, its static assets, and the memo it shows.
 * Only a valid `(Draft)` folder token qualifies, never a bare folder name.
 * @param {string} method
 * @param {string} pathOnly
 */
export function isPublicApproveViewPath(method, pathOnly) {
  const m = String(method).toUpperCase();
  if (m !== "GET" && m !== "HEAD") return false;
  const p = String(pathOnly || "");
  if (APPROVE_VIEW_STATIC.has(p)) return true;
  // pdf.js build used by the phone PDF canvas viewer (no Draft UI login).
  if (p.startsWith("/vendor/pdfjs/")) return true;
  const hit =
    /^\/(?:approve|preview)\/([^/]+)\/?$/.exec(p) ||
    /^\/api\/drafts\/([^/]+)\/?$/.exec(p) ||
    /^\/api\/drafts\/([^/]+)\/(?:photo\/\d+\/\d+|doc-view|signed-pdf|preview-pdf)\/?$/.exec(p);
  return Boolean(hit && TOKEN_SEGMENT.test(hit[1]) && folderFromToken(hit[1]));
}

/**
 * Approve / Request changes POSTs and OTP send. They skip the Draft UI cookie
 * but are guarded by createApproveGate (OTP preferred, else password).
 * @param {string} method
 * @param {string} pathOnly
 */
export function isApproveActionPath(method, pathOnly) {
  return (
    String(method).toUpperCase() === "POST" &&
    /^\/api\/drafts\/[^/]+\/(approve|request-changes|approve-otp\/send)\/?$/.test(
      String(pathOnly || "")
    )
  );
}

/** @param {string} s */
function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest();
}

const FAIL_LIMIT = 8;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

/**
 * When true, Approve / Request changes refuse unless email OTP is configured
 * (no open-dev and no password-only fallback).
 * Triggers on REQUIRE_APPROVE_OTP=1/true, or NODE_ENV=production (unless
 * ALLOW_OPEN_APPROVE=1 for emergency local recovery).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function requireApproveOtpInEnv(env = process.env) {
  const forced = String(env.REQUIRE_APPROVE_OTP || "")
    .trim()
    .toLowerCase();
  if (forced === "1" || forced === "true" || forced === "yes") return true;
  if (forced === "0" || forced === "false" || forced === "no") return false;
  const allowOpen = String(env.ALLOW_OPEN_APPROVE || "")
    .trim()
    .toLowerCase();
  if (allowOpen === "1" || allowOpen === "true" || allowOpen === "yes") {
    return false;
  }
  return String(env.NODE_ENV || "").trim().toLowerCase() === "production";
}

/**
 * Guard for Approve / Request changes.
 * Prefer email OTP when `opts.otp` is configured (SMTP + APPROVE_OTP_EMAIL);
 * otherwise the approve password (`approvePassword` / `X-Approve-Password`).
 * In production / REQUIRE_APPROVE_OTP, missing OTP fails closed (503).
 * A Draft UI session cookie alone never satisfies either path.
 *
 * @param {{
 *   approvePassword?: string,
 *   draftPassword?: string,
 *   now?: () => number,
 *   requireOtp?: boolean,
 *   otp?: { configured: boolean, authInfo: () => object, consumeCode: Function } | null,
 * }} [opts]
 */
export function createApproveGate(opts = {}) {
  const otp = opts.otp && opts.otp.configured ? opts.otp : null;
  const requireOtp =
    opts.requireOtp !== undefined
      ? Boolean(opts.requireOtp)
      : requireApproveOtpInEnv();
  const { secret, source: passwordSource } = resolveApproveActionPassword(opts);
  const now = opts.now || Date.now;
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const fails = new Map();

  /** @param {import("express").Request} req */
  function clientKey(req) {
    return String(req.ip || req.socket?.remoteAddress || "unknown");
  }

  if (!otp && requireOtp) {
    /** @type {import("express").RequestHandler} */
    function refused(req, res, _next) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(503).json({
        error:
          "Email OTP is required in production (set SMTP_* and APPROVE_OTP_EMAIL in .env)",
        code: "APPROVE_OTP_NOT_CONFIGURED",
      });
    }
    return {
      required: true,
      mode: "otp_required",
      source: "otp_required",
      otpEmailHint: "",
      otp: null,
      requireOtp: true,
      middleware: refused,
    };
  }

  if (otp) {
    const info = otp.authInfo();
    /** @type {import("express").RequestHandler} */
    function otpMiddleware(req, res, next) {
      res.setHeader("Cache-Control", "no-store");
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const given = String(
        body.approveOtp ?? body.otp ?? req.headers["x-approve-otp"] ?? ""
      ).trim();
      try {
        otp.consumeCode(req, given, {
          folder: String(req.params?.folder || ""),
        });
        next();
      } catch (err) {
        return res.status(err.status || 401).json({
          error: String(err.message || err),
          code: err.code || "APPROVE_OTP_INVALID",
        });
      }
    }
    return {
      required: true,
      mode: "otp",
      source: "otp",
      otpEmailHint: info.otpEmailHint || "",
      otp,
      requireOtp,
      middleware: otpMiddleware,
    };
  }

  /** @type {import("express").RequestHandler} */
  function middleware(req, res, next) {
    if (!secret) return next();
    res.setHeader("Cache-Control", "no-store");
    const key = clientKey(req);
    const t = now();
    const rec = fails.get(key);
    if (rec && rec.resetAt <= t) fails.delete(key);
    const cur = fails.get(key);
    if (cur && cur.count >= FAIL_LIMIT) {
      return res.status(429).json({
        error: "Too many wrong passwords. Try again in a few minutes.",
        code: "APPROVE_PASSWORD_LOCKED",
      });
    }
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const given = String(
      body.approvePassword ?? req.headers["x-approve-password"] ?? ""
    ).trim();
    if (!given) {
      return res.status(401).json({
        error: "Approve password required",
        code: "APPROVE_PASSWORD_REQUIRED",
      });
    }
    if (!crypto.timingSafeEqual(sha256(given), sha256(secret))) {
      const nextRec = cur || { count: 0, resetAt: t + FAIL_WINDOW_MS };
      nextRec.count += 1;
      fails.set(key, nextRec);
      return res.status(401).json({
        error: "Incorrect approve password",
        code: "APPROVE_PASSWORD_INVALID",
      });
    }
    fails.delete(key);
    next();
  }

  return {
    required: Boolean(secret),
    mode: secret ? "password" : "none",
    source: passwordSource,
    otpEmailHint: "",
    otp: null,
    requireOtp,
    middleware,
  };
}

/**
 * @param {string} password
 * @returns {string}
 */
export function sessionTokenForPassword(password) {
  return crypto
    .createHmac("sha256", SESSION_HMAC_SALT)
    .update(password)
    .digest("hex");
}

/**
 * @param {import("express").Request} req
 * @returns {Record<string, string>}
 */
export function parseCookies(req) {
  const header = req.headers?.cookie;
  if (!header) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of String(header).split(";")) {
    const idx = part.indexOf("=");
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/**
 * @param {string} token
 * @param {{ secure?: boolean, name?: string, maxAgeSec?: number }} [opts]
 * @returns {string}
 */
export function buildAuthSetCookie(token, opts = {}) {
  const maxAge = Math.max(
    300,
    Number(opts.maxAgeSec) || resolveSessionTtlSec()
  );
  const parts = [
    `${opts.name || COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(maxAge)}`,
  ];
  if (opts.secure) parts.push("Secure");
  return parts.join("; ");
}

/**
 * Clear the session cookie. Include Secure when the request is HTTPS so browsers
 * drop the Secure cookie that Cloudflare-tunnel logins set.
 * Also emit a clear for the legacy v1 cookie name.
 * @param {{ secure?: boolean }} [opts]
 * @returns {string[]}
 */
export function buildAuthClearCookies(opts = {}) {
  const base = ["Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (opts.secure) base.push("Secure");
  const suffix = base.join("; ");
  return [
    `${COOKIE_NAME}=; ${suffix}`,
    // Legacy cookie from pre-v2 gate — clear so old sessions cannot linger.
    `sm_draft_auth=; ${suffix}`,
  ];
}

/** @deprecated Use buildAuthClearCookies */
export function buildAuthClearCookie(opts = {}) {
  return buildAuthClearCookies(opts)[0];
}

/**
 * @param {import("express").Request} req
 * @returns {boolean}
 */
export function requestLooksHttps(req) {
  if (req.secure) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return proto === "https";
}

/**
 * @param {string} [errorMessage]
 * @param {string} [nextPath]
 * @returns {string}
 */
export function loginPageHtml(errorMessage = "", nextPath = "/", opts = {}) {
  const err = errorMessage
    ? `<p class="err" role="alert">${escapeHtml(errorMessage)}</p>`
    : "";
  const next = safeNextPath(nextPath);
  const nextField =
    next && next !== "/"
      ? `\n      <input type="hidden" name="next" value="${escapeHtml(next)}" />`
      : `\n      <input type="hidden" name="next" value="/" />`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta http-equiv="Cache-Control" content="no-store" />
  <title>Site Memo Draft — Login</title>
  <style>
    :root { color-scheme: light; --ink: #1a1a1a; --muted: #5a5a5a; --line: #c8c8c8; --bg: #f6f4f0; --err: #8b1a1a; }
    * { box-sizing: border-box; }
    html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
    body {
      margin: 0;
      min-height: 100vh;
      min-height: 100dvh;
      display: grid;
      place-items: center;
      padding: max(1rem, env(safe-area-inset-top)) max(1rem, env(safe-area-inset-right)) max(1rem, env(safe-area-inset-bottom)) max(1rem, env(safe-area-inset-left));
      font-family: "Segoe UI", Tahoma, sans-serif;
      background: linear-gradient(160deg, #ebe6de 0%, #f6f4f0 45%, #e2e8e4 100%);
      color: var(--ink);
    }
    main { width: min(22rem, 100%); padding: 1.5rem 1.4rem 1.6rem; border: 1px solid var(--line); background: rgba(255,255,255,0.92); border-radius: 10px; }
    h1 { margin: 0 0 0.35rem; font-size: 1.25rem; font-weight: 650; }
    p.sub { margin: 0 0 1.1rem; color: var(--muted); font-size: 0.9rem; line-height: 1.35; }
    label { display: block; font-size: 0.85rem; margin-bottom: 0.35rem; }
    input[type="password"] {
      width: 100%;
      min-height: 2.75rem;
      padding: 0.65rem 0.75rem;
      border: 1px solid var(--line);
      border-radius: 6px;
      font: inherit;
      font-size: 1rem;
    }
    button {
      margin-top: 0.9rem;
      width: 100%;
      min-height: 2.85rem;
      padding: 0.7rem 0.85rem;
      border: 1px solid #333;
      border-radius: 6px;
      background: #222;
      color: #fff;
      font: inherit;
      font-size: 1rem;
      cursor: pointer;
    }
    button:hover { background: #000; }
    .err { margin: 0 0 0.85rem; color: var(--err); font-size: 0.9rem; }
    .hint { margin: 1rem 0 0; color: var(--muted); font-size: 0.8rem; line-height: 1.4; }
    .hint a { color: var(--ink); }
  </style>
</head>
<body>
  <main>
    <h1>Site Memo Draft</h1>
    <p class="sub">Enter the Draft UI password to continue.</p>
    ${err}
    <form method="post" action="${LOGIN_PATH}" autocomplete="current-password">${nextField}
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required autofocus />
      <button type="submit">Sign in</button>
    </form>
    <p class="hint">Already signed in on this browser? <a href="${LOGOUT_PATH}">Sign out</a> (or open with <code>?logout=1</code>).</p>
  </main>
</body>
</html>`;
}

/**
 * @param {string} s
 * @returns {string}
 */
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * @param {string} expectedToken
 * @param {string | undefined} got
 * @returns {boolean}
 */
export function tokensMatch(expectedToken, got) {
  if (!got || typeof got !== "string") return false;
  const a = Buffer.from(expectedToken);
  const b = Buffer.from(got);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Paths that stay reachable without a session when the gate is on.
 * @param {string} pathOnly
 * @returns {boolean}
 */
export function isPublicAuthPath(pathOnly) {
  const p = String(pathOnly || "");
  return (
    p === LOGIN_PATH ||
    p === `${LOGIN_PATH}/` ||
    p === LOGOUT_PATH ||
    p === `${LOGOUT_PATH}/` ||
    p === AUTH_STATUS_PATH
  );
}

/**
 * @param {import("express").Request} req
 * @returns {boolean}
 */
export function requestWantsLogout(req) {
  const q = req.query?.logout;
  if (q === undefined || q === null) return false;
  const raw = Array.isArray(q) ? q[0] : q;
  const s = String(raw).trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "";
}

/**
 * Build Express middleware + login/logout routes.
 * - Draft password set → every route needs the Draft UI session cookie, except
 *   the token-link view of one memo (approve/preview page + its data) and the
 *   Approve / Request changes POSTs, which are guarded by createApproveGate.
 * - No Draft password → no-op middleware (open local access).
 * - POST /login is IP rate-limited like approve password (8 fails / 10 min).
 *
 * @param {{
 *   password?: string,
 *   sessionTtlSec?: number,
 *   now?: () => number,
 *   loginFailLimit?: number,
 *   loginFailWindowMs?: number,
 * }} [opts]
 * @returns {{
 *   enabled: boolean,
 *   passwordLength: number,
 *   sessionTtlSec: number,
 *   middleware: import("express").RequestHandler,
 *   mountLoginRoutes: (app: import("express").Express) => void
 * }}
 */
export function createDraftUiAuth(opts = {}) {
  const password = String(opts.password ?? resolveDraftUiPassword()).trim();
  const passwordLength = password.length;
  const draftEnabled = Boolean(password);
  const sessionTtlSec =
    opts.sessionTtlSec !== undefined
      ? Math.max(300, Math.floor(Number(opts.sessionTtlSec) || DEFAULT_SESSION_TTL_SEC))
      : resolveSessionTtlSec();
  const now = opts.now || Date.now;
  const failLimit = Math.max(
    1,
    Number(opts.loginFailLimit) || LOGIN_FAIL_LIMIT
  );
  const failWindowMs = Math.max(
    60_000,
    Number(opts.loginFailWindowMs) || LOGIN_FAIL_WINDOW_MS
  );

  if (!draftEnabled) {
    return {
      enabled: false,
      passwordLength: 0,
      sessionTtlSec,
      middleware(_req, _res, next) {
        next();
      },
      mountLoginRoutes(app) {
        mountPublicAuthStatus(app, false);
        app.get(LOGOUT_PATH, (req, res) => {
          res.setHeader("Cache-Control", "no-store");
          for (const c of buildAuthClearCookies({
            secure: requestLooksHttps(req),
          })) {
            res.append("Set-Cookie", c);
          }
          res.redirect(302, "/");
        });
      },
    };
  }

  const expectedToken = sessionTokenForPassword(password);
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const loginFails = new Map();

  /** @param {import("express").Request} req */
  function clientKey(req) {
    return String(req.ip || req.socket?.remoteAddress || "unknown");
  }

  /** @param {import("express").Request} req */
  function hasDraftSession(req) {
    return tokensMatch(expectedToken, parseCookies(req)[COOKIE_NAME]);
  }

  /** @type {import("express").RequestHandler} */
  function middleware(req, res, next) {
    res.setHeader("Cache-Control", "no-store");

    // ?logout=1 on any URL clears the session and forces the login page.
    if (requestWantsLogout(req)) {
      for (const c of buildAuthClearCookies({
        secure: requestLooksHttps(req),
      })) {
        res.append("Set-Cookie", c);
      }
      return res.redirect(302, LOGIN_PATH);
    }

    const pathOnly = String(req.path || "");
    if (isPublicAuthPath(pathOnly)) return next();
    if (
      isPublicApproveViewPath(req.method, pathOnly) ||
      isApproveActionPath(req.method, pathOnly)
    ) {
      return next();
    }

    if (hasDraftSession(req)) return next();

    // APIs and non-document fetches get 401 JSON; navigations/static get login redirect.
    const accept = String(req.headers.accept || "");
    const wantsJson =
      pathOnly.startsWith("/api/") ||
      accept.includes("application/json") ||
      String(req.headers["x-requested-with"] || "").toLowerCase() ===
        "xmlhttprequest";

    if (wantsJson || pathOnly.startsWith("/api/")) {
      return res.status(401).json({
        error: "Unauthorized",
        login: LOGIN_PATH,
        authRequired: true,
      });
    }

    const nextUrl = `${req.originalUrl || "/"}`;
    const q =
      nextUrl &&
      nextUrl !== LOGIN_PATH &&
      !nextUrl.startsWith(`${LOGIN_PATH}?`) &&
      !nextUrl.includes("logout=")
        ? `?next=${encodeURIComponent(nextUrl)}`
        : "";
    return res.redirect(302, `${LOGIN_PATH}${q}`);
  }

  /**
   * @param {import("express").Express} app
   */
  function mountLoginRoutes(app) {
    mountPublicAuthStatus(app, true);

    app.get(LOGIN_PATH, (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (requestWantsLogout(req)) {
        for (const c of buildAuthClearCookies({
          secure: requestLooksHttps(req),
        })) {
          res.append("Set-Cookie", c);
        }
        return res.type("html").status(200).send(loginPageHtml("Signed out.", "/"));
      }
      const next = safeNextPath(req.query?.next);
      if (hasDraftSession(req)) {
        return res.redirect(302, next);
      }
      res.type("html").status(200).send(loginPageHtml("", next));
    });

    app.post(LOGIN_PATH, (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const submitted = String(body.password ?? "").trim();
      const next = safeNextPath(body.next ?? req.query?.next);
      const secure = requestLooksHttps(req);
      const key = clientKey(req);
      const t = now();
      const rec = loginFails.get(key);
      if (rec && rec.resetAt <= t) loginFails.delete(key);
      const cur = loginFails.get(key);
      if (cur && cur.count >= failLimit) {
        return res
          .type("html")
          .status(429)
          .send(
            loginPageHtml(
              "Too many wrong passwords. Try again in a few minutes.",
              next
            )
          );
      }

      if (
        submitted &&
        crypto.timingSafeEqual(sha256(submitted), sha256(password))
      ) {
        loginFails.delete(key);
        res.setHeader(
          "Set-Cookie",
          buildAuthSetCookie(expectedToken, { secure, maxAgeSec: sessionTtlSec })
        );
        return res.redirect(302, next);
      }

      const nextRec = cur || { count: 0, resetAt: t + failWindowMs };
      nextRec.count += 1;
      loginFails.set(key, nextRec);
      res
        .type("html")
        .status(401)
        .send(loginPageHtml("Incorrect password.", next));
    });

    app.get(LOGOUT_PATH, (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      for (const c of buildAuthClearCookies({
        secure: requestLooksHttps(req),
      })) {
        res.append("Set-Cookie", c);
      }
      res.type("html").status(200).send(loginPageHtml("Signed out.", "/"));
    });

    app.post(LOGOUT_PATH, (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      for (const c of buildAuthClearCookies({
        secure: requestLooksHttps(req),
      })) {
        res.append("Set-Cookie", c);
      }
      res.redirect(302, LOGIN_PATH);
    });
  }

  return {
    enabled: draftEnabled,
    passwordLength,
    sessionTtlSec,
    middleware,
    mountLoginRoutes,
  };
}

/**
 * @param {import("express").Express} app
 * @param {boolean} authRequired
 */
function mountPublicAuthStatus(app, authRequired) {
  app.get(AUTH_STATUS_PATH, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      authRequired: Boolean(authRequired),
      login: LOGIN_PATH,
      logout: LOGOUT_PATH,
    });
  });
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function safeNextPath(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  const s = String(raw ?? "/").trim() || "/";
  if (!s.startsWith("/") || s.startsWith("//") || s.includes("://")) return "/";
  if (s === LOGIN_PATH || s.startsWith(`${LOGIN_PATH}?`)) return "/";
  if (s === LOGOUT_PATH || s.startsWith(`${LOGOUT_PATH}?`)) return "/";
  // Strip logout query so post-login redirect does not immediately sign out.
  if (/(?:^|[?&])logout=/i.test(s)) {
    try {
      const u = new URL(s, "http://local.invalid");
      u.searchParams.delete("logout");
      const cleaned = u.pathname + (u.search || "");
      return cleaned === LOGIN_PATH ? "/" : cleaned || "/";
    } catch {
      return "/";
    }
  }
  return s;
}
