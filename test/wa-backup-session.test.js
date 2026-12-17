import assert from "node:assert/strict";
import test from "node:test";
import { Boom } from "@hapi/boom";
import { describeDisconnect, DisconnectReason } from "../src/wa-backup/session.js";

test("describeDisconnect extracts CB:failure attributes on 401 loggedOut", () => {
  const err = new Boom("Connection Failure", {
    statusCode: DisconnectReason.loggedOut,
    data: { reason: "401", location: "clb", type: "device_removed" },
  });
  assert.deepEqual(describeDisconnect({ error: err }), {
    statusCode: 401,
    loggedOut: true,
    reason: "Connection Failure",
    failureAttrs: { reason: "401", location: "clb", type: "device_removed" },
  });
});

test("describeDisconnect extracts CB:stream:error BinaryNode details", () => {
  const err = new Boom("Stream Errored (conflict)", {
    statusCode: DisconnectReason.connectionReplaced,
    data: {
      tag: "stream:error",
      attrs: { code: "440" },
      content: [{ tag: "conflict", attrs: { type: "replaced" } }],
    },
  });
  assert.deepEqual(describeDisconnect({ error: err }), {
    statusCode: 440,
    loggedOut: false,
    reason: "Stream Errored (conflict)",
    streamTag: "stream:error",
    streamAttrs: { code: "440" },
    streamChildren: ["conflict"],
  });
});

test("describeDisconnect handles WebSocket Error and empty input", () => {
  const wsErr = new Boom("WebSocket Error (read ECONNRESET)", {
    statusCode: 500,
    data: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
  });
  assert.deepEqual(describeDisconnect({ error: wsErr }), {
    statusCode: 500,
    loggedOut: false,
    reason: "WebSocket Error (read ECONNRESET)",
    code: "ECONNRESET",
  });
  assert.deepEqual(describeDisconnect(undefined), {
    statusCode: undefined,
    loggedOut: false,
  });
});
