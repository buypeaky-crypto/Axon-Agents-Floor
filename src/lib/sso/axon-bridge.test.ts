import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AXON_AUDIENCE,
  AXON_CALLBACK,
  BridgeMemory,
  identityFromAccount,
  issueCode,
  signAssertion,
  verifyAssertion,
} from "./axon-bridge.ts";

const SECRET = "test-bridge-secret-not-used-in-production-00";

function issued(provider: "google" | "x", subject: string, now: number) {
  const identity = identityFromAccount({
    provider,
    accountId: subject,
    email: provider === "google" ? "ada@example.com" : null,
    emailVerified: provider === "google",
    name: "Ada",
  });
  if (!identity.ok) throw new Error("fixture");
  return issueCode({ identity: identity.identity, state: "state-value-0001", nonce: "nonce-value-0001", now });
}

describe("axon bridge codes", () => {
  it("rejects an expired code", () => {
    const now = 1_000_000;
    const { code, record } = issued("google", "google-subject-1", now);
    const store = new BridgeMemory();
    store.put(record);
    const result = store.exchange({
      secretOk: true,
      redirectUri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
      state: "state-value-0001",
      nonce: "nonce-value-0001",
      now: record.expiresAt,
      code,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error, "expired");
  });

  it("rejects a replayed code", () => {
    const now = 1_000_000;
    const { code, record } = issued("google", "google-subject-1", now);
    const store = new BridgeMemory();
    store.put(record);
    const first = store.exchange({
      secretOk: true,
      redirectUri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
      state: "state-value-0001",
      nonce: "nonce-value-0001",
      now: now + 1_000,
      code,
    });
    const second = store.exchange({
      secretOk: true,
      redirectUri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
      state: "state-value-0001",
      nonce: "nonce-value-0001",
      now: now + 1_000,
      code,
    });
    assert.equal(first.ok, true);
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.error, "reused");
  });

  it("rejects a mismatched state and the wrong audience", () => {
    const now = 1_000_000;
    const { code, record } = issued("x", "x-subject-9", now);
    const store = new BridgeMemory();
    store.put(record);
    const state = store.exchange({
      secretOk: true,
      redirectUri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
      state: "other-state-0001",
      nonce: "nonce-value-0001",
      now: now + 1_000,
      code,
    });
    const audience = store.exchange({
      secretOk: true,
      redirectUri: AXON_CALLBACK,
      audience: "https://evil.example",
      state: "state-value-0001",
      nonce: "nonce-value-0001",
      now: now + 1_000,
      code,
    });
    assert.equal(state.ok, false);
    if (!state.ok) assert.equal(state.error, "state");
    assert.equal(audience.ok, false);
    if (!audience.ok) assert.equal(audience.error, "audience");
    assert.equal(record.usedAt, null);
  });

  it("keeps provider subject and does not treat email as the identity", () => {
    const emailOnly = identityFromAccount({
      provider: "google",
      accountId: "ada@example.com",
      email: "ada@example.com",
      emailVerified: true,
      name: "Ada",
    });
    assert.equal(emailOnly.ok, false);
    const now = 1_000_000;
    const google = issued("google", "google-subject-1", now);
    const x = issued("x", "x-subject-9", now);
    const store = new BridgeMemory();
    store.put(google.record);
    store.put(x.record);
    const a = store.exchange({
      secretOk: true,
      redirectUri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
      state: "state-value-0001",
      nonce: "nonce-value-0001",
      now: now + 1_000,
      code: google.code,
    });
    const b = store.exchange({
      secretOk: true,
      redirectUri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
      state: "state-value-0001",
      nonce: "nonce-value-0001",
      now: now + 1_000,
      code: x.code,
    });
    assert.equal(a.ok && a.assertion.sub, "google-subject-1");
    assert.equal(a.ok && a.assertion.provider, "google");
    assert.equal(a.ok && a.assertion.admin, false);
    assert.equal(b.ok && b.assertion.sub, "x-subject-9");
    assert.equal(b.ok && b.assertion.provider, "x");
    assert.equal(b.ok && b.assertion.email, null);
    if (a.ok && b.ok) assert.notEqual(a.assertion.sub, b.assertion.sub);
  });

  it("signs the assertion and rejects a bad client secret", () => {
    const now = 1_000_000;
    const { code, record } = issued("google", "google-subject-1", now);
    const store = new BridgeMemory();
    store.put(record);
    const denied = store.exchange({
      secretOk: false,
      redirectUri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
      state: "state-value-0001",
      nonce: "nonce-value-0001",
      now: now + 1_000,
      code,
    });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.error, "client_auth");
    const ok = store.exchange({
      secretOk: true,
      redirectUri: "https://axon.velmmotions.me/api/auth/agentfloor/callback",
      audience: AXON_AUDIENCE,
      state: "state-value-0001",
      nonce: "nonce-value-0001",
      now: now + 1_000,
      code,
    });
    assert.equal(ok.ok, true);
    if (!ok.ok) return;
    const signature = signAssertion(ok.assertion, SECRET);
    assert.equal(verifyAssertion(ok.assertion, signature, SECRET), true);
    assert.equal(verifyAssertion(ok.assertion, signature, "other-secret"), false);
  });
});
