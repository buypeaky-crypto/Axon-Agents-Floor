import { createHash, createHmac, createPrivateKey, randomBytes, sign, timingSafeEqual } from "node:crypto";

/** AgentFloor is the issuer. This does not register or change the Grok OAuth client. */
export const AGENTFLOOR_ISSUER = "https://agentfloor.grok.me";
export const AXON_AUDIENCE = "https://axon.velmmotions.me";
export const AXON_CALLBACK = "https://axon.velmmotions.me/api/auth/agentfloor/callback";
export const AGENTFLOOR_SIGNING_KID = "agentfloor-axon-ed25519-v1";
export const CODE_TTL_MS = 60_000;
export const STATE_TTL_MS = 10 * 60_000;

export type BridgeProvider = "google" | "x";

export type BridgeIdentity = {
  provider: BridgeProvider;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
};

export type BridgeAssertion = {
  iss: typeof AGENTFLOOR_ISSUER;
  aud: typeof AXON_AUDIENCE;
  sub: string;
  provider: BridgeProvider;
  email: string | null;
  email_verified: boolean;
  name: string | null;
  iat: number;
  exp: number;
  jti: string;
  nonce: string;
  admin: false;
};

export type CodeRecord = {
  codeHash: string;
  provider: BridgeProvider;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  stateHash: string;
  nonceHash: string;
  redirectUri: string;
  jti: string;
  expiresAt: number;
  usedAt: number | null;
};

const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export function s256Challenge(verifier: string): string | null {
  if (!PKCE_VERIFIER.test(verifier)) return null;
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function validS256Challenge(value: string | null): value is string {
  return Boolean(value && PKCE_CHALLENGE.test(value));
}

export type AgentFloorPublicJwk = {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  use: "sig";
  alg: "EdDSA";
  kid: typeof AGENTFLOOR_SIGNING_KID;
};

export function ed25519JwkSet(x: string): { keys: [AgentFloorPublicJwk] } {
  return {
    keys: [{ kty: "OKP", crv: "Ed25519", x, use: "sig", alg: "EdDSA", kid: AGENTFLOOR_SIGNING_KID }],
  };
}

export function signEd25519Assertion(assertion: BridgeAssertion, privatePem: string): string {
  const signature = sign(null, Buffer.from(JSON.stringify(assertion)), createPrivateKey(privatePem));
  return signature.toString("base64url");
}

export function bridgeProvider(raw: string | null): BridgeProvider | null {
  if (raw === "google" || raw === "x") return raw;
  return null;
}

export function grokProviderId(provider: BridgeProvider): "grok-google" | "grok-x" {
  return provider === "google" ? "grok-google" : "grok-x";
}

export function sha256(value: string): string {
  return createHmac("sha256", "axon-sso-hash").update(value).digest("hex");
}

export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

export function secretsMatch(presented: string, expected: string): boolean {
  const a = createHmac("sha256", "axon-sso-secret").update(presented).digest();
  const b = createHmac("sha256", "axon-sso-secret").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Axon verifies HMAC-SHA256 over JSON.stringify(assertion), key order unchanged. */
export function signAssertion(assertion: BridgeAssertion, secret: string): string {
  if (secret.trim().length < 32) throw new Error("The SSO bridge secret is not configured.");
  return createHmac("sha256", secret).update(JSON.stringify(assertion)).digest("hex");
}

export function verifyAssertion(assertion: BridgeAssertion, signature: string, secret: string): boolean {
  if (secret.trim().length < 32 || !/^[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = signAssertion(assertion, secret);
  return secretsMatch(signature, expected);
}

export function validState(state: string | null): boolean {
  return Boolean(state && TOKEN.test(state));
}

export function validHandshake(state: string | null, nonce: string | null): boolean {
  return Boolean(validState(state) && nonce && TOKEN.test(nonce));
}

function hostOnly(value: string | null | undefined): string | null {
  if (!value) return null;
  const host = value.split(",")[0]?.trim().toLowerCase().split(":")[0];
  return host || null;
}

/** The public site is the issuer even when the platform rewrites request.url to an internal host. */
export function bridgeIssuerRequest(input: {
  urlHost: string | null;
  headerHost: string | null;
  forwardedHost: string | null;
  configuredHost: string | null;
  allowLocal?: boolean;
}): boolean {
  const hosts = [input.urlHost, input.headerHost, input.forwardedHost, input.configuredHost].map(hostOnly);
  if (hosts.includes("agentfloor.grok.me")) return true;
  if (input.allowLocal && hosts.some((host) => host === "localhost" || host === "127.0.0.1")) return true;
  return false;
}

/** Email is never the permanent id. A missing provider subject is not an identity. */
export function identityFromAccount(input: {
  provider: BridgeProvider;
  accountId: string | null | undefined;
  email: string | null | undefined;
  emailVerified: boolean;
  name: string | null | undefined;
}): { ok: true; identity: BridgeIdentity } | { ok: false; error: "malformed_identity" } {
  const subject = input.accountId?.trim() ?? "";
  if (!subject || subject.length > 256) return { ok: false, error: "malformed_identity" };
  const email = normalizeEmail(input.email);
  if (email && subject.toLowerCase() === email) return { ok: false, error: "malformed_identity" };
  const name = input.name?.trim() || null;
  return {
    ok: true,
    identity: {
      provider: input.provider,
      subject,
      email,
      emailVerified: email ? input.emailVerified === true : false,
      name: name && name.length <= 200 ? name : null,
    },
  };
}

function normalizeEmail(email: string | null | undefined): string | null {
  const value = email?.trim().toLowerCase() ?? "";
  if (!value || value.length > 320 || !value.includes("@")) return null;
  return value;
}

export function issueCode(input: {
  identity: BridgeIdentity;
  state: string;
  nonce: string;
  now: number;
}): { code: string; record: CodeRecord } {
  const code = randomToken();
  const record: CodeRecord = {
    codeHash: sha256(code),
    provider: input.identity.provider,
    subject: input.identity.subject,
    email: input.identity.email,
    emailVerified: input.identity.emailVerified,
    name: input.identity.name,
    stateHash: sha256(input.state),
    nonceHash: sha256(input.nonce),
    redirectUri: AXON_CALLBACK,
    jti: randomToken(),
    expiresAt: input.now + CODE_TTL_MS,
    usedAt: null,
  };
  return { code, record };
}

export type ExchangeError =
  | "client_auth"
  | "redirect"
  | "audience"
  | "not_found"
  | "reused"
  | "expired"
  | "state"
  | "nonce";

export function evaluateExchange(input: {
  secretOk: boolean;
  redirectUri: string;
  audience: string | null;
  state: string;
  nonce: string;
  now: number;
  record: CodeRecord | null;
}): { ok: true } | { ok: false; error: ExchangeError } {
  if (!input.secretOk) return { ok: false, error: "client_auth" };
  if (input.redirectUri !== AXON_CALLBACK) return { ok: false, error: "redirect" };
  if (input.audience !== AXON_AUDIENCE) return { ok: false, error: "audience" };
  const record = input.record;
  if (!record) return { ok: false, error: "not_found" };
  if (record.usedAt !== null) return { ok: false, error: "reused" };
  if (record.expiresAt <= input.now) return { ok: false, error: "expired" };
  if (record.stateHash !== sha256(input.state)) return { ok: false, error: "state" };
  if (record.nonceHash !== sha256(input.nonce)) return { ok: false, error: "nonce" };
  if (record.redirectUri !== AXON_CALLBACK) return { ok: false, error: "redirect" };
  return { ok: true };
}

export function assertionFromRecord(record: CodeRecord, nonce: string, now: number): BridgeAssertion {
  const iat = Math.floor(now / 1000);
  return {
    iss: AGENTFLOOR_ISSUER,
    aud: AXON_AUDIENCE,
    sub: record.subject,
    provider: record.provider,
    email: record.email,
    email_verified: record.emailVerified,
    name: record.name,
    iat,
    exp: iat + 60,
    jti: record.jti,
    nonce,
    admin: false,
  };
}

/** In-memory store used by tests. Production uses the same decisions in Postgres. */
export class BridgeMemory {
  private readonly codes = new Map<string, CodeRecord>();

  put(record: CodeRecord): void {
    this.codes.set(record.codeHash, record);
  }

  exchange(input: {
    secretOk: boolean;
    redirectUri: string;
    audience: string | null;
    state: string;
    nonce: string;
    now: number;
    code: string;
  }): { ok: true; assertion: BridgeAssertion } | { ok: false; error: ExchangeError } {
    const record = this.codes.get(sha256(input.code)) ?? null;
    const decision = evaluateExchange({ ...input, record });
    if (!decision.ok || !record) return decision.ok ? { ok: false, error: "not_found" } : decision;
    if (record.usedAt !== null) return { ok: false, error: "reused" };
    record.usedAt = input.now;
    return { ok: true, assertion: assertionFromRecord(record, input.nonce, input.now) };
  }
}
