import assert from "node:assert/strict";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  sign as signEd25519,
} from "node:crypto";
import test from "node:test";
import {
  AgentFloorAssertionError,
  AGENTFLOOR_ISSUER,
  AGENTFLOOR_SIGNING_KID,
  AGENTFLOOR_JWKS_URL,
  createAgentFloorExchangeRequest,
  signAgentFloorAssertion,
  verifyAgentFloorExchange,
  AXON_AUDIENCE,
  AXON_CALLBACK,
  type AgentFloorAssertion,
  type AgentFloorEd25519Jwk,
  type AgentFloorExchange,
} from "./agentfloor-sso.shared.ts";

const secret = "test-bridge-secret-with-at-least-32-characters";
const nowMs = 1_800_000_000_000;
const verifier = "v".repeat(43);
const edKeyPair = generateKeyPairSync("ed25519");
const publicJwk = {
  ...(edKeyPair.publicKey.export({ format: "jwk" }) as {
    kty: "OKP";
    crv: "Ed25519";
    x: string;
  }),
  use: "sig" as const,
  alg: "EdDSA" as const,
  kid: AGENTFLOOR_SIGNING_KID,
  key_ops: ["verify"],
} satisfies AgentFloorEd25519Jwk;

function assertion(overrides: Partial<AgentFloorAssertion> = {}): AgentFloorAssertion {
  return {
    iss: AGENTFLOOR_ISSUER,
    aud: AXON_AUDIENCE,
    sub: "google-provider-subject-1",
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

function hmacExchange(
  value: AgentFloorAssertion,
  overrides: Partial<AgentFloorExchange> = {},
): AgentFloorExchange {
  return {
    assertion: value,
    signature: signAgentFloorAssertion(value, secret),
    issuer: AGENTFLOOR_ISSUER,
    // Old deployments omit this field; no algorithm means legacy HMAC.
    ...overrides,
  };
}

function eddsaExchange(
  value: AgentFloorAssertion,
  overrides: Partial<AgentFloorExchange> = {},
): AgentFloorExchange {
  const signature = signEd25519(
    null,
    Buffer.from(JSON.stringify(value)),
    edKeyPair.privateKey,
  ).toString("base64url");
  return {
    assertion: value,
    signature,
    issuer: AGENTFLOOR_ISSUER,
    algorithm: "EdDSA",
    kid: AGENTFLOOR_SIGNING_KID,
    ...overrides,
  };
}

async function verify(
  input: unknown,
  provider: "google" | "x" = "google",
  nonce = "nonce-expected",
) {
  return verifyAgentFloorExchange(input, {
    secret,
    expectedNonce: nonce,
    expectedProvider: provider,
    nowMs,
    publicJwk,
  });
}

test("builds the complete fixed exchange request with the Axon-only PKCE verifier", () => {
  assert.deepEqual(
    createAgentFloorExchangeRequest("one-time-code", "flow-state", "flow-nonce", verifier),
    {
      code: "one-time-code",
      state: "flow-state",
      nonce: "flow-nonce",
      code_verifier: verifier,
      redirect_uri: AXON_CALLBACK,
      audience: AXON_AUDIENCE,
    },
  );
  assert.equal(AXON_CALLBACK, "https://axon.velmmotions.me/api/auth/agentfloor/callback");
  assert.equal(AXON_AUDIENCE, "https://axon.velmmotions.me");
  assert.equal(AGENTFLOOR_JWKS_URL, "https://agentfloor.grok.me/.well-known/axon-sso.jwks");
  assert.throws(
    () => createAgentFloorExchangeRequest("one-time-code", "flow-state", "flow-nonce", "short"),
    AgentFloorAssertionError,
  );
  assert.throws(
    () => createAgentFloorExchangeRequest("", "flow-state", "flow-nonce", verifier),
    AgentFloorAssertionError,
  );
});

test("accepts a correctly signed Google HMAC assertion with exact JSON.stringify bytes", async () => {
  const value = assertion();
  const body = hmacExchange(value);
  const expected = createHmac("sha256", secret)
    .update(JSON.stringify(value))
    .digest("hex");
  assert.equal(signAgentFloorAssertion(value, secret), expected);
  assert.deepEqual(await verify(body), {
    provider: "google",
    subject: "google-provider-subject-1",
    email: "ada@example.com",
    emailVerified: true,
    name: "Ada",
  });
});

test("accepts an X Ed25519 assertion using the pinned public key id", async () => {
  const value = assertion({
    sub: "x-provider-subject-9",
    provider: "x",
    email: "not-verified@example.com",
    email_verified: false,
  });
  const body = eddsaExchange(value);
  assert.deepEqual(await verify(body, "x"), {
    provider: "x",
    subject: "x-provider-subject-9",
    email: "not-verified@example.com",
    emailVerified: false,
    name: "Ada",
  });
});

test("accepts Ed25519 even when Axon has no HMAC secret configured", async () => {
  const body = eddsaExchange(assertion());
  const result = await verifyAgentFloorExchange(body, {
    expectedNonce: "nonce-expected",
    expectedProvider: "google",
    nowMs,
    publicJwk,
  });
  assert.equal(result.subject, "google-provider-subject-1");
});

test("rejects a bad HMAC or Ed25519 signature", async () => {
  const hmac = hmacExchange(assertion());
  await assert.rejects(
    verify({ ...hmac, signature: "0".repeat(64) }),
    AgentFloorAssertionError,
  );
  const eddsa = eddsaExchange(assertion());
  await assert.rejects(
    verify({ ...eddsa, signature: "A".repeat(86) }),
    AgentFloorAssertionError,
  );
});

test("rejects a wrong Ed25519 key id and a malformed public key set", async () => {
  const body = eddsaExchange(assertion(), { kid: "untrusted-key-id" });
  await assert.rejects(verify(body), AgentFloorAssertionError);
  await assert.rejects(
    verifyAgentFloorExchange(eddsaExchange(assertion()), {
      expectedNonce: "nonce-expected",
      expectedProvider: "google",
      nowMs,
      publicJwk: { ...publicJwk, kid: "untrusted-key-id" },
    }),
    AgentFloorAssertionError,
  );
});

test("rejects the wrong audience, issuer, provider, and nonce", async () => {
  await assert.rejects(
    verify(hmacExchange(assertion({ aud: "https://evil.example" }))),
    AgentFloorAssertionError,
  );
  await assert.rejects(
    verify(hmacExchange(assertion({ iss: "https://evil.example" }))),
    AgentFloorAssertionError,
  );
  await assert.rejects(
    verify(hmacExchange(assertion({ provider: "x" }))),
    AgentFloorAssertionError,
  );
  await assert.rejects(
    verify(hmacExchange(assertion()), "google", "wrong-nonce"),
    AgentFloorAssertionError,
  );
});

test("rejects expired, future-issued, non-second, and overlong assertions", async () => {
  await assert.rejects(
    verify(hmacExchange(assertion({ exp: nowMs / 1000 - 1 }))),
    AgentFloorAssertionError,
  );
  await assert.rejects(
    verify(hmacExchange(assertion({ iat: nowMs / 1000 + 60 }))),
    AgentFloorAssertionError,
  );
  await assert.rejects(
    verify(hmacExchange(assertion({ exp: nowMs / 1000 + 600 }))),
    AgentFloorAssertionError,
  );
  await assert.rejects(
    verify(hmacExchange(assertion({ iat: nowMs, exp: nowMs + 60_000 }))),
    AgentFloorAssertionError,
  );
});

test("requires a stable provider subject and rejects missing or email-valued subjects", async () => {
  await assert.rejects(
    verify(hmacExchange(assertion({ sub: "" }))),
    AgentFloorAssertionError,
  );
  await assert.rejects(
    verify(hmacExchange(assertion({ sub: "ada@example.com" }))),
    AgentFloorAssertionError,
  );
});

test("requires admin=false and does not accept an omitted admin claim", async () => {
  await assert.rejects(
    verify(hmacExchange(assertion({ admin: true }))),
    AgentFloorAssertionError,
  );
  const missing = { ...assertion() } as Partial<AgentFloorAssertion>;
  delete missing.admin;
  await assert.rejects(
    verify(hmacExchange(missing as AgentFloorAssertion)),
    AgentFloorAssertionError,
  );
});

test("rejects a legacy HMAC assertion if the bridge secret is not configured", async () => {
  await assert.rejects(
    verifyAgentFloorExchange(hmacExchange(assertion()), {
      expectedNonce: "nonce-expected",
      expectedProvider: "google",
      nowMs,
      publicJwk,
    }),
    AgentFloorAssertionError,
  );
});

test("uses the fixed versioned Ed25519 signing-key pin", () => {
  assert.equal(AGENTFLOOR_SIGNING_KID, "agentfloor-axon-ed25519-v1");
  const digest = createHash("sha256").update(verifier).digest("base64url");
  assert.equal(digest.length, 43);
});
