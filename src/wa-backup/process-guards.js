/**
 * Keep the wa-backup daemon alive when Baileys internal retry/session
 * handshake hits a transient server error (e.g. bad-request / Boom 400).
 *
 * Background: Baileys `messages-recv` fires `retryMutex.mutex(sendRetryRequest)`
 * without a .catch. On ciphertext decrypt failure it may call
 * requestPlaceholderResend → sendPeerDataOperationMessage → assertSessions →
 * query, which can reject with Error("bad-request") / Boom 400. Node ≥15
 * defaults unhandled rejections to throw, which kills the whole process —
 * even after media was already saved.
 */

const RETRY_STACK_MARKERS = [
  "sendRetryRequest",
  "requestPlaceholderResend",
  "sendPeerDataOperationMessage",
  "assertSessions",
  "relayMessage",
  "messages-recv",
  "messages-send",
];

/**
 * @param {unknown} err
 * @returns {string}
 */
export function errorMessage(err) {
  if (err == null) return "";
  if (typeof err === "string") return err;
  if (typeof err?.message === "string") return err.message;
  return String(err);
}

/**
 * @param {unknown} err
 * @returns {string}
 */
export function errorStack(err) {
  if (err && typeof err === "object" && typeof err.stack === "string") {
    return err.stack;
  }
  return "";
}

/**
 * Baileys `assertNodeErrorFree` throws Boom(text, { data: +attrs.code }), so the
 * WhatsApp IQ code lives in `err.data` (often 400) while Boom's own
 * `output.statusCode` stays 500. Prefer `data` when it is a numeric code.
 *
 * @param {unknown} err
 * @returns {number|undefined}
 */
export function boomStatusCode(err) {
  if (err == null || typeof err !== "object") return undefined;
  const candidates = [err.data, err.output?.statusCode, err.statusCode];
  for (const code of candidates) {
    if (typeof code === "number" && Number.isFinite(code)) return code;
    if (typeof code === "string" && /^\d+$/.test(code)) return Number(code);
  }
  return undefined;
}

/**
 * True for Baileys retry/session handshake failures that must not kill the daemon.
 * @param {unknown} err
 */
export function isBaileysRetrySessionError(err) {
  const msg = errorMessage(err).toLowerCase();
  const stack = errorStack(err);
  const status = boomStatusCode(err);

  const isBadRequest =
    msg === "bad-request" ||
    msg.includes("bad-request") ||
    status === 400;

  if (!isBadRequest) {
    // Also swallow closely related encrypt/session IQ failures on the retry path.
    const isSessionIq =
      status === 403 ||
      msg.includes("forbidden") ||
      msg.includes("item-not-found") ||
      msg.includes("not-authorized");
    if (!isSessionIq) return false;
  }

  // Prefer stack evidence that this came from Baileys retry/session code.
  if (RETRY_STACK_MARKERS.some((m) => stack.includes(m))) return true;

  // Boom from assertNodeErrorFree often has a short stack; treat plain
  // bad-request / 400 as non-fatal for this receive-only daemon.
  if (isBadRequest) return true;

  return false;
}

/**
 * Wrap Baileys sock methods that participate in retry/session handshake so
 * failures are logged and swallowed when callers (or future Baileys paths)
 * await them. Internal closure calls still need process-level guards.
 *
 * @param {object} sock
 * @param {{ warn?: Function, error?: Function }} logger
 */
export function hardenBaileysSocket(sock, logger) {
  if (!sock || typeof sock !== "object") return sock;

  const wrap = (name) => {
    const orig = sock[name];
    if (typeof orig !== "function") return;
    sock[name] = async function hardened(...args) {
      try {
        return await orig.apply(this, args);
      } catch (err) {
        if (isBaileysRetrySessionError(err)) {
          logger?.warn?.(
            {
              err: errorMessage(err),
              statusCode: boomStatusCode(err),
              method: name,
            },
            "Baileys retry/session call failed (swallowed; daemon continues)"
          );
          return undefined;
        }
        throw err;
      }
    };
  };

  for (const name of [
    "sendRetryRequest",
    "requestPlaceholderResend",
    "sendPeerDataOperationMessage",
    "assertSessions",
  ]) {
    wrap(name);
  }

  return sock;
}

/**
 * Install process-level handlers once so Baileys retry bad-request cannot
 * terminate the Node process. Other unexpected errors still exit.
 *
 * @param {{ warn?: Function, error?: Function, info?: Function }} logger
 * @returns {{ uninstall: () => void }}
 */
export function installProcessGuards(logger) {
  const onUnhandledRejection = (reason) => {
    if (isBaileysRetrySessionError(reason)) {
      logger?.warn?.(
        {
          err: errorMessage(reason),
          statusCode: boomStatusCode(reason),
        },
        "Unhandled Baileys retry/session rejection swallowed — daemon stays up"
      );
      return;
    }
    logger?.error?.(
      { err: errorMessage(reason), stack: errorStack(reason) },
      "Unhandled rejection — exiting"
    );
    process.exit(1);
  };

  const onUncaughtException = (err) => {
    if (isBaileysRetrySessionError(err)) {
      logger?.warn?.(
        {
          err: errorMessage(err),
          statusCode: boomStatusCode(err),
        },
        "Uncaught Baileys retry/session exception swallowed — daemon stays up"
      );
      return;
    }
    logger?.error?.(
      { err: errorMessage(err), stack: errorStack(err) },
      "Uncaught exception — exiting"
    );
    process.exit(1);
  };

  process.on("unhandledRejection", onUnhandledRejection);
  process.on("uncaughtException", onUncaughtException);

  return {
    uninstall() {
      process.off("unhandledRejection", onUnhandledRejection);
      process.off("uncaughtException", onUncaughtException);
    },
  };
}
