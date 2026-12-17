import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  AgentFloorAssertionError,
  createAgentFloorExchangeRequest,
  signAgentFloorAssertion,
  verifyAgentFloorExchange,
  AXON_AUDIENCE,
  AXON_CALLBACK,
  type AgentFloorAssertion,
  type AgentFloorExchange,
} from "./agentfloor-sso.shared.ts";

const secret = "test-bridge-secret-with-at-least-32-characters";
const nowMs = 1_800_000_000_000;

function assertion(overrides: Partial<AgentFloorAssertion> = {}): AgentFloorAssertion {
  return {
    iss: "https://agentfloor.grok.me",
    aud: "https://axon.velmmotions.me",
    sub: "google-subject-1",
    provider: "google",
    email: "ada@example.com",
    email_verified: true,
    name: "Ada",
    iat: nowMs / 1000,
    exp: nowMs / 1000 + 60,
    jti: "jti-unique-001",
    nonce: "nonce-expected",
    admin: false,
    ...overrides,
  };
}

function exchange(
  value: AgentFloorAssertion,
  overrides: Partial<AgentFloorExchange> = {},
): AgentFloorExchange {
  return {
    assertion: value,
    signature: signAgentFloorAssertion(value, secret),
    issuer: "https://agentfloor.grok.me",
    ...overrides,
  };
}

function verify(
  input: unknown,
  provider: "google" | "x" = "google",
  nonce = "nonce-expected",
) {
  return verifyAgentFloorExchange(input, {
    secret,
    expectedNonce: nonce,
    expectedProvider: provider,
    nowMs,
  });
}

test("builds the complete one-time exchange request required by AgentFloor", () => {
  assert.deepEqual(
    createAgentFloorExchangeRequest("one-time-code", "flow-state", "flow-nonce"),
    {
      code: "one-time-code",
      state: "flow-state",
      nonce: "flow-nonce",
      redirect_uri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
    },
  );
  assert.throws(
    () => createAgentFloorExchangeRequest("", "flow-state", "flow-nonce"),
    AgentFloorAssertionError,
  );
});

test("accepts a correctly signed Google assertion and preserves provider subject", () => {
  const result = verify(exchange(assertion()));
  assert.deepEqual(result, {
    provider: "google",
    subject: "google-subject-1",
    email: "ada@example.com",
    emailVerified: true,
    name: "Ada",
  });
});

test("accepts a separate X subject without trusting an unverified email", () => {
  const value = assertion({
    sub: "x-subject-9",
    provider: "x",
    email: "ada@example.com",
    email_verified: false,
  });
  const result = verify(exchange(value), "x");
  assert.equal(result.provider, "x");
  assert.equal(result.subject, "x-subject-9");
  assert.equal(result.emailVerified, false);
});

test("rejects the wrong audience, issuer, provider and nonce", () => {
  assert.throws(
    () => verify(exchange(assertion({ aud: "https://evil.example" }))),
    AgentFloorAssertionError,
  );
  assert.throws(
    () => verify(exchange(assertion({ iss: "https://evil.example" }))),
    AgentFloorAssertionError,
  );
  assert.throws(
    () => verify(exchange(assertion({ provider: "x" }))),
    AgentFloorAssertionError,
  );
  assert.throws(() => verify(exchange(assertion()), "google", "wrong-nonce"), AgentFloorAssertionError);
});

test("rejects expired, future-issued and excessively long assertions", () => {
  assert.throws(
    () => verify(exchange(assertion({ exp: nowMs / 1000 - 1 }))),
    AgentFloorAssertionError,
  );
  assert.throws(
    () => verify(exchange(assertion({ iat: nowMs / 1000 + 60 }))),
    AgentFloorAssertionError,
  );
  assert.throws(
    () => verify(exchange(assertion({ exp: nowMs / 1000 + 600 }))),
    AgentFloorAssertionError,
  );
});

test("rejects bad signatures, malformed signatures and privileged assertions", () => {
  const valid = exchange(assertion());
  assert.throws(
    () => verify({ ...valid, signature: "0".repeat(64) }),
    AgentFloorAssertionError,
  );
  assert.throws(
    () => verify({ ...valid, signature: "not-a-signature" }),
    AgentFloorAssertionError,
  );
  assert.throws(
    () => verify(exchange(assertion({ admin: true }))),
    AgentFloorAssertionError,
  );
});

test("rejects short secrets and missing stable subjects", () => {
  assert.throws(() => signAgentFloorAssertion(assertion(), "too-short"), AgentFloorAssertionError);
  assert.throws(
    () =>
      verify(exchange(assertion({ sub: "" }))),
    AgentFloorAssertionError,
  );
});

test("signature is HMAC-SHA256 over the serialized assertion", () => {
  const value = assertion();
  const expected = createHmac("sha256", secret)
    .update(JSON.stringify(value))
    .digest("hex");
  assert.equal(signAgentFloorAssertion(value, secret), expected);
});
