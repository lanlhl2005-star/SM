import assert from "node:assert/strict";
import test from "node:test";
import { Boom } from "@hapi/boom";
import {
  boomStatusCode,
  errorMessage,
  hardenBaileysSocket,
  installProcessGuards,
  isBaileysRetrySessionError,
} from "../src/wa-backup/process-guards.js";

test("isBaileysRetrySessionError detects plain bad-request", () => {
  assert.equal(isBaileysRetrySessionError(new Error("bad-request")), true);
});

test("isBaileysRetrySessionError detects Boom 400 with retry stack", () => {
  // Matches Baileys assertNodeErrorFree: Boom(text, { data: +attrs.code })
  const err = new Boom("bad-request", { data: 400 });
  err.stack = `Error: bad-request
    at assertNodeErrorFree (generic-utils.js:46)
    at query (Socket/socket.js)
    at assertSessions (Socket/messages-send.js)
    at relayMessage (messages-send.js)
    at sendPeerDataOperationMessage (messages-send.js)
    at sendRetryRequest (Socket/messages-recv.js)`;
  assert.equal(isBaileysRetrySessionError(err), true);
  assert.equal(boomStatusCode(err), 400);
  assert.equal(err.output?.statusCode, 500, "Boom default status is 500");
});

test("isBaileysRetrySessionError rejects unrelated errors", () => {
  assert.equal(isBaileysRetrySessionError(new Error("ENOENT")), false);
  assert.equal(isBaileysRetrySessionError(new Boom("fail", { statusCode: 500 })), false);
  assert.equal(isBaileysRetrySessionError(null), false);
});

test("errorMessage handles string and Error", () => {
  assert.equal(errorMessage("bad-request"), "bad-request");
  assert.equal(errorMessage(new Error("x")), "x");
});

test("hardenBaileysSocket swallows retry bad-request and rethrows others", async () => {
  const warnings = [];
  const logger = {
    warn: (obj) => warnings.push(obj),
  };
  const sock = {
    async sendRetryRequest() {
      throw new Error("bad-request");
    },
    async assertSessions() {
      throw new Error("boom unrelated");
    },
  };

  hardenBaileysSocket(sock, logger);

  const ok = await sock.sendRetryRequest();
  assert.equal(ok, undefined);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].method, "sendRetryRequest");

  await assert.rejects(() => sock.assertSessions(), /boom unrelated/);
});

test("installProcessGuards registers handlers that swallow Baileys retry errors", () => {
  const warnings = [];
  const logger = {
    warn: (_obj, msg) => warnings.push(msg),
    error: () => {
      throw new Error("should not error-log Baileys retry");
    },
  };

  const beforeRejection = process.listenerCount("unhandledRejection");
  const beforeException = process.listenerCount("uncaughtException");
  const guards = installProcessGuards(logger);
  try {
    assert.equal(
      process.listenerCount("unhandledRejection"),
      beforeRejection + 1
    );
    assert.equal(
      process.listenerCount("uncaughtException"),
      beforeException + 1
    );

    const err = new Error("bad-request");
    err.stack = `${err.stack}\n    at sendRetryRequest (messages-recv.js)`;
    // Invoke our listener directly (avoid emitting a real unhandledRejection,
    // which node:test would treat as a test failure).
    const listeners = process.listeners("unhandledRejection");
    const ours = listeners[listeners.length - 1];
    ours(err);
    assert.ok(
      warnings.some((m) => String(m).includes("swallowed")),
      "expected swallowed warning"
    );
  } finally {
    guards.uninstall();
  }
  assert.equal(process.listenerCount("unhandledRejection"), beforeRejection);
  assert.equal(process.listenerCount("uncaughtException"), beforeException);
});
