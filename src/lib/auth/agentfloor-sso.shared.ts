import {
  createHmac,
  createPublicKey,
  timingSafeEqual,
  verify as verifyEd25519,
} from "node:crypto";

export const AGENTFLOOR_ISSUER = "https://agentfloor.grok.me";
export const AXON_AUDIENCE = "https://axon.velmmotions.me";
export const AXON_CALLBACK = `${AXON_AUDIENCE}/api/auth/agentfloor/callback`;
export const AGENTFLOOR_JWKS_URL = `${AGENTFLOOR_ISSUER}/.well-known/axon-sso.jwks`;
/** Versioned key-id pin. A key rotation must deliberately change this constant. */
export const AGENTFLOOR_SIGNING_KID = "agentfloor-axon-ed25519-v1";

export type AgentFloorExchangeRequest = {
  code: string;
  state: string;
  nonce: string;
  code_verifier: string;
  redirect_uri: typeof AXON_CALLBACK;
  audience: typeof AXON_AUDIENCE;
};

export function createAgentFloorExchangeRequest(
  code: string,
  state: string,
  nonce: string,
  codeVerifier: string,
): AgentFloorExchangeRequest {
  if (!code.trim() || !state.trim() || !nonce.trim()) {
    throw new AgentFloorAssertionError("AgentFloor exchange requires code, state, and nonce.");
  }
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeVerifier)) {
    throw new AgentFloorAssertionError("AgentFloor exchange requires a valid PKCE verifier.");
  }
  return {
    code,
    state,
    nonce,
    code_verifier: codeVerifier,
    redirect_uri: AXON_CALLBACK,
    audience: AXON_AUDIENCE,
  };
}

export type AgentFloorProvider = "google" | "x";

export type AgentFloorAssertion = {
  iss: string;
  aud: string;
  sub: string;
  provider: AgentFloorProvider;
  email?: string | null;
  email_verified?: boolean;
  name?: string | null;
  iat: number;
  exp: number;
  jti: string;
  nonce: string;
  admin?: boolean;
};

export type AgentFloorExchange = {
  assertion: AgentFloorAssertion;
  signature: string;
  issuer: string;
  algorithm?: "HS256" | "EdDSA";
  kid?: string;
};

export type VerifiedAgentFloorIdentity = {
  provider: AgentFloorProvider;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
};

export type AgentFloorEd25519Jwk = {
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  use?: "sig";
  alg?: "EdDSA";
  kid: string;
  key_ops?: string[];
};

export class AgentFloorAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentFloorAssertionError";
  }
}

/** HMAC mode preserves JSON.stringify property order exactly. */
export function signAgentFloorAssertion(
  assertion: AgentFloorAssertion,
  secret: string,
): string {
  if (secret.trim().length < 32) {
    throw new AgentFloorAssertionError("The SSO bridge secret is not configured.");
  }
  return createHmac("sha256", secret).update(JSON.stringify(assertion)).digest("hex");
}

function timestampSeconds(value: number): number {
  if (!Number.isInteger(value) || value < 1_000_000_000 || value > 1_000_000_000_000) {
    throw new AgentFloorAssertionError("Identity assertion timestamps must be Unix seconds.");
  }
  return value;
}

function validEmail(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 320 &&
    !value.includes(" ") &&
    value.indexOf("@") > 0 &&
    value.lastIndexOf(".") > value.indexOf("@") + 1 &&
    !value.endsWith(".")
  );
}

async function fetchPinnedAgentFloorJwk(): Promise<AgentFloorEd25519Jwk> {
  let response: Response;
  try {
    response = await fetch(AGENTFLOOR_JWKS_URL, {
      method: "GET",
      headers: { accept: "application/jwk-set+json, application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new AgentFloorAssertionError("Could not fetch AgentFloor's signing key over HTTPS.");
  }
  if (!response.ok) {
    throw new AgentFloorAssertionError("AgentFloor's public signing key is unavailable.");
  }
  const body = await response.text();
  if (body.length > 16_384) {
    throw new AgentFloorAssertionError("AgentFloor's signing key response is too large.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    throw new AgentFloorAssertionError("AgentFloor's signing key response is invalid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { keys?: unknown }).keys)) {
    throw new AgentFloorAssertionError("AgentFloor's signing key set is malformed.");
  }

  const keys = (parsed as { keys: unknown[] }).keys;
  if (keys.length !== 1) {
    throw new AgentFloorAssertionError("AgentFloor's signing key set must contain exactly one pinned key.");
  }
  const jwk = keys[0] as Partial<AgentFloorEd25519Jwk> | null;
  if (
    !jwk ||
    jwk.kty !== "OKP" ||
    jwk.crv !== "Ed25519" ||
    typeof jwk.x !== "string" ||
    jwk.kid !== AGENTFLOOR_SIGNING_KID ||
    jwk.alg !== "EdDSA" ||
    jwk.use !== "sig"
  ) {
    throw new AgentFloorAssertionError("AgentFloor's signing key id or type does not match the pin.");
  }
  return jwk as AgentFloorEd25519Jwk;
}

function verifyEd25519Signature(
  assertion: AgentFloorAssertion,
  signature: string,
  jwk: AgentFloorEd25519Jwk,
): boolean {
  if (
    jwk.kid !== AGENTFLOOR_SIGNING_KID ||
    jwk.kty !== "OKP" ||
    jwk.crv !== "Ed25519" ||
    !/^[A-Za-z0-9_-]{86}$/.test(signature)
  ) return false;
  const signatureBytes = Buffer.from(signature, "base64url");
  if (signatureBytes.length !== 64 || signatureBytes.toString("base64url") !== signature) return false;
  try {
    const nodeJwk = JSON.parse(JSON.stringify(jwk)) as import("node:crypto").JsonWebKey;
    const publicKey = createPublicKey({
      key: nodeJwk,
      format: "jwk",
    });
    return verifyEd25519(
      null,
      Buffer.from(JSON.stringify(assertion)),
      publicKey,
      signatureBytes,
    );
  } catch {
    return false;
  }
}

/** Verify claims first, then the active HMAC or pinned Ed25519 signature. */
export async function verifyAgentFloorExchange(
  input: unknown,
  options: {
    secret?: string;
    expectedNonce: string;
    expectedProvider: AgentFloorProvider;
    nowMs?: number;
    /** Test seam; production always fetches the pinned JWK over HTTPS. */
    publicJwk?: AgentFloorEd25519Jwk;
  },
): Promise<VerifiedAgentFloorIdentity> {
  if (!input || typeof input !== "object") {
    throw new AgentFloorAssertionError("Invalid bridge response.");
  }

  const exchange = input as Partial<AgentFloorExchange>;
  const assertion = exchange.assertion;
  if (!assertion || typeof assertion !== "object") {
    throw new AgentFloorAssertionError("Missing identity assertion.");
  }

  if (exchange.issuer !== AGENTFLOOR_ISSUER || assertion.iss !== AGENTFLOOR_ISSUER) {
    throw new AgentFloorAssertionError("Unexpected identity issuer.");
  }
  if (assertion.aud !== AXON_AUDIENCE) {
    throw new AgentFloorAssertionError("Identity assertion has the wrong audience.");
  }
  if (assertion.provider !== options.expectedProvider) {
    throw new AgentFloorAssertionError("Identity provider does not match the sign-in request.");
  }
  if (assertion.nonce !== options.expectedNonce) {
    throw new AgentFloorAssertionError("Identity assertion nonce does not match.");
  }
  if (typeof assertion.sub !== "string" || !assertion.sub.trim() || assertion.sub.length > 512) {
    throw new AgentFloorAssertionError("Identity assertion has no valid provider subject.");
  }
  if (
    typeof assertion.email === "string" &&
    assertion.sub.toLowerCase() === assertion.email.trim().toLowerCase()
  ) {
    throw new AgentFloorAssertionError("Email cannot be used as the permanent provider subject.");
  }
  if (typeof assertion.jti !== "string" || !assertion.jti.trim() || assertion.jti.length > 256) {
    throw new AgentFloorAssertionError("Identity assertion has no valid unique identifier.");
  }
  if (assertion.admin !== false) {
    throw new AgentFloorAssertionError("The identity bridge must never grant owner privileges.");
  }

  const nowSeconds = (options.nowMs ?? Date.now()) / 1000;
  const issuedAt = timestampSeconds(assertion.iat);
  const expiresAt = timestampSeconds(assertion.exp);
  if (issuedAt > nowSeconds + 30 || issuedAt < nowSeconds - 300) {
    throw new AgentFloorAssertionError("Identity assertion is outside its valid issue window.");
  }
  if (expiresAt <= nowSeconds || expiresAt <= issuedAt || expiresAt - issuedAt > 120) {
    throw new AgentFloorAssertionError("Identity assertion has expired or has an invalid lifetime.");
  }

  if (typeof exchange.signature !== "string") {
    throw new AgentFloorAssertionError("Identity assertion signature is missing.");
  }

  const algorithm = exchange.algorithm ?? "HS256";
  if (algorithm === "HS256") {
    const secret = options.secret?.trim() ?? "";
    if (secret.length < 32) {
      throw new AgentFloorAssertionError("The HMAC bridge secret is not configured.");
    }
    if (!/^[a-f0-9]{64}$/i.test(exchange.signature)) {
      throw new AgentFloorAssertionError("Identity assertion HMAC signature is malformed.");
    }
    const expectedSignature = signAgentFloorAssertion(assertion as AgentFloorAssertion, secret);
    const expectedBytes = Buffer.from(expectedSignature, "hex");
    const actualBytes = Buffer.from(exchange.signature, "hex");
    if (
      expectedBytes.length !== actualBytes.length ||
      !timingSafeEqual(expectedBytes, actualBytes)
    ) {
      throw new AgentFloorAssertionError("Identity assertion HMAC signature is invalid.");
    }
  } else if (algorithm === "EdDSA") {
    if (exchange.kid !== AGENTFLOOR_SIGNING_KID) {
      throw new AgentFloorAssertionError("Identity assertion signing key id is not pinned.");
    }
    const jwk = options.publicJwk ?? await fetchPinnedAgentFloorJwk();
    if (!verifyEd25519Signature(assertion as AgentFloorAssertion, exchange.signature, jwk)) {
      throw new AgentFloorAssertionError("Identity assertion Ed25519 signature is invalid.");
    }
  } else {
    throw new AgentFloorAssertionError("Identity assertion signature algorithm is not supported.");
  }

  const email = validEmail(assertion.email) ? assertion.email.trim().toLowerCase() : null;
  const emailVerified = email !== null && assertion.email_verified === true;
  const name =
    typeof assertion.name === "string" && assertion.name.trim()
      ? assertion.name.trim().slice(0, 160)
      : "Axon member";

  return {
    provider: options.expectedProvider,
    subject: assertion.sub,
    email,
    emailVerified,
    name,
  };
}
