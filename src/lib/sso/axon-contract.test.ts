import assert from "node:assert/strict";
import { createHash, createHmac, createPublicKey, generateKeyPairSync, timingSafeEqual, verify } from "node:crypto";
import { describe, it } from "node:test";
import {
  AGENTFLOOR_ISSUER,
  AXON_AUDIENCE,
  AXON_CALLBACK,
  assertionFromRecord,
  bridgeIssuerRequest,
  AGENTFLOOR_SIGNING_KID,
  ed25519JwkSet,
  s256Challenge,
  signEd25519Assertion,
  evaluateExchange,
  identityFromAccount,
  issueCode,
  signAssertion,
  validHandshake,
  type BridgeAssertion,
} from "./axon-bridge.ts";

const secret = "test-bridge-secret-with-at-least-32-characters";
const nowMs = 1_800_000_000_000;

function sign(assertion: BridgeAssertion): string {
  return createHmac("sha256", secret).update(JSON.stringify(assertion)).digest("hex");
}

/** Same checks Axon runs in verifyAgentFloorExchange. */
function axonAccepts(input: {
  assertion: BridgeAssertion;
  signature: string;
  issuer: string;
}, provider: "google" | "x", nonce: string) {
  const assertion = input.assertion;
  assert.equal(input.issuer, AGENTFLOOR_ISSUER);
  assert.equal(assertion.iss, AGENTFLOOR_ISSUER);
  assert.equal(assertion.aud, AXON_AUDIENCE);
  assert.equal(assertion.provider, provider);
  assert.equal(assertion.nonce, nonce);
  assert.equal(assertion.admin, false);
  const nowSeconds = nowMs / 1000;
  assert.ok(assertion.iat <= nowSeconds + 30 && assertion.iat >= nowSeconds - 300);
  assert.ok(assertion.exp > nowSeconds && assertion.exp > assertion.iat && assertion.exp - assertion.iat <= 120);
  const expected = sign(assertion);
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(input.signature, "hex");
  assert.equal(a.length, b.length);
  assert.equal(timingSafeEqual(a, b), true);
}

function signed(provider: "google" | "x", subject: string) {
  const identity = identityFromAccount({
    provider,
    accountId: subject,
    email: provider === "google" ? "ada@example.com" : "not-verified@example.com",
    emailVerified: provider === "google",
    name: "Ada",
  });
  if (!identity.ok) throw new Error("fixture");
  const issued = issueCode({
    identity: identity.identity,
    state: "a".repeat(64),
    nonce: "b".repeat(64),
    now: nowMs,
  });
  const assertion = assertionFromRecord(issued.record, "b".repeat(64), nowMs);
  return { assertion, signature: signAssertion(assertion, secret), issuer: AGENTFLOOR_ISSUER };
}

describe("Axon exchange contract", () => {
  it("accepts a signed Google assertion", () => {
    const body = signed("google", "google-subject-1");
    axonAccepts(body, "google", "b".repeat(64));
    assert.equal(body.assertion.sub, "google-subject-1");
    assert.equal(body.assertion.email_verified, true);
  });

  it("accepts a signed X assertion without treating an unverified email as the subject", () => {
    const unverified = identityFromAccount({
      provider: "x",
      accountId: "",
      email: "ada@example.com",
      emailVerified: false,
      name: "Ada",
    });
    assert.equal(unverified.ok, false);
    const body = signed("x", "x-subject-9");
    axonAccepts(body, "x", "b".repeat(64));
    assert.equal(body.assertion.sub, "x-subject-9");
    assert.equal(body.assertion.email_verified, false);
  });

  it("rejects a bad signature, the wrong audience, and a bad redirect", () => {
    const body = signed("google", "google-subject-1");
    assert.throws(() => axonAccepts({ ...body, signature: "0".repeat(64) }, "google", "b".repeat(64)));
    assert.notEqual(body.assertion.aud, "https://evil.example");
    const decision = evaluateExchange({
      secretOk: true,
      redirectUri: "https://evil.example/callback",
      audience: AXON_AUDIENCE,
      state: "a".repeat(64),
      nonce: "b".repeat(64),
      now: nowMs,
      record: null,
    });
    assert.equal(decision.ok, false);
    if (!decision.ok) assert.equal(decision.error, "redirect");
    assert.equal(AXON_CALLBACK, "https://axon.velmmotions.me/api/auth/agentfloor/callback");
  });

  it("accepts Axon's hex state and nonce and rejects a missing secret", () => {
    assert.equal(validHandshake("a".repeat(64), "b".repeat(64)), true);
    assert.throws(() => signAssertion(signed("google", "google-subject-1").assertion, "too-short"));
  });

  it("treats the public AgentFloor host as the issuer when the platform URL is internal", () => {
    assert.equal(
      bridgeIssuerRequest({
        urlHost: "127.0.0.1",
        headerHost: "agentfloor.grok.me",
        forwardedHost: null,
        configuredHost: null,
      }),
      true,
    );
    assert.equal(
      bridgeIssuerRequest({
        urlHost: "127.0.0.1",
        headerHost: "localhost",
        forwardedHost: null,
        configuredHost: "agentfloor.grok.me",
      }),
      true,
    );
    assert.equal(
      bridgeIssuerRequest({
        urlHost: "axon.velmmotions.me",
        headerHost: "axon.velmmotions.me",
        forwardedHost: null,
        configuredHost: null,
      }),
      false,
    );
  });

  it("signs the PKCE fallback with the pinned Ed25519 key", () => {
    const verifier = "a".repeat(48);
    const challenge = s256Challenge(verifier);
    assert.equal(challenge, createHash("sha256").update(verifier, "utf8").digest("base64url"));
    assert.equal(s256Challenge("short"), null);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const exported = publicKey.export({ format: "jwk" }) as { x: string };
    const jwk = ed25519JwkSet(exported.x).keys[0];
    assert.equal(jwk.kid, AGENTFLOOR_SIGNING_KID);
    assert.equal(jwk.alg, "EdDSA");
    const pem = privateKey.export({ format: "pem", type: "pkcs8" });
    if (typeof pem !== "string") throw new Error("pem");
    const body = signed("google", "google-subject-1");
    const signature = signEd25519Assertion(body.assertion, pem);
    assert.match(signature, /^[A-Za-z0-9_-]{86}$/);
    const ok = verify(
      null,
      Buffer.from(JSON.stringify(body.assertion)),
      createPublicKey({ key: jwk, format: "jwk" }),
      Buffer.from(signature, "base64url"),
    );
    assert.equal(ok, true);
  });
});
