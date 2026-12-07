import assert from "node:assert/strict";
import test from "node:test";
import {
  createApproveOtp,
  maskEmail,
  resolveApproveOtpConfig,
} from "../src/approve-otp.js";

test("maskEmail keeps first local char and domain", () => {
  assert.equal(maskEmail("ks.ho@example.com"), "k****@example.com");
  assert.equal(maskEmail("a@b.co"), "a**@b.co");
  assert.equal(maskEmail(""), "");
});

test("resolveApproveOtpConfig requires host, user, pass, and email", () => {
  assert.equal(resolveApproveOtpConfig({}).configured, false);
  assert.equal(
    resolveApproveOtpConfig({
      SMTP_HOST: "corpmail1.netvigator.com",
      SMTP_PORT: "25",
      SMTP_USER: "elv128wmk@lapkeieng.com.hk",
      SMTP_PASS: "",
      APPROVE_OTP_EMAIL: "someone@example.com",
    }).configured,
    false
  );
  const ok = resolveApproveOtpConfig({
    SMTP_HOST: "corpmail1.netvigator.com",
    SMTP_PORT: "25",
    SMTP_USER: "elv128wmk@lapkeieng.com.hk",
    SMTP_PASS: "secret",
    APPROVE_OTP_EMAIL: "someone@example.com",
    APPROVE_OTP_TTL_SEC: "300",
  });
  assert.equal(ok.configured, true);
  assert.equal(ok.port, 25);
  assert.equal(ok.ttlMs, 300_000);
  assert.equal(ok.host, "corpmail1.netvigator.com");
});

test("createApproveOtp send + consume is single-use", async () => {
  /** @type {import("nodemailer").SendMailOptions[]} */
  const sent = [];
  const otp = createApproveOtp({
    email: "ks@example.test",
    smtp: { host: "h", port: 25, user: "u", pass: "p" },
    ttlMs: 120_000,
    sendMail: async (msg) => {
      sent.push(msg);
    },
  });
  assert.equal(otp.configured, true);
  assert.equal(otp.authInfo().mode, "otp");

  const req = { ip: "203.0.113.9" };
  await otp.sendCode(req, { folder: "tok1" });
  const code = sent[0].text.match(/\b(\d{6})\b/)[1];
  otp.consumeCode(req, code, { folder: "tok1" });
  assert.throws(
    () => otp.consumeCode(req, code, { folder: "tok1" }),
    (err) => err.code === "APPROVE_OTP_REQUIRED"
  );
});
