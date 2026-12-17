import { createHmac, timingSafeEqual } from "node:crypto";

export const AGENTFLOOR_ISSUER = "https://agentfloor.grok.me";
export const AXON_AUDIENCE = "https://axon.velmmotions.me";

export const AXON_CALLBACK = `${AXON_AUDIENCE}/api/auth/agentfloor/callback`;

export type AgentFloorExchangeRequest = {
  code: string;
  state: string;
  nonce: string;
  redirect_uri: typeof AXON_CALLBACK;
  audience: typeof AXON_AUDIENCE;
};

export function createAgentFloorExchangeRequest(
  code: string,
  state: string,
  nonce: string,
): AgentFloorExchangeRequest {
  if (!code.trim() || !state.trim() || !nonce.trim()) {
    throw new AgentFloorAssertionError("AgentFloor exchange requires code, state, and nonce.");
  }
  return {
    code,
    state,
    nonce,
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
};

export type VerifiedAgentFloorIdentity = {
  provider: AgentFloorProvider;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
};

export class AgentFloorAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentFloorAssertionError";
  }
}

/**
 * AgentFloor signs the exact JSON serialization of its assertion with
 * HMAC-SHA256. Both applications must serialize the assertion identically.
 */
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
  // Accept Unix seconds or Unix milliseconds; reject all other units by
  // applying the same bounded lifetime checks below.
  return value > 1_000_000_000_000 ? value / 1000 : value;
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
/** Verify issuer, audience, nonce, provider, lifetime and HMAC before trusting claims. */
export function verifyAgentFloorExchange(
  input: unknown,
  options: {
    secret: string;
    expectedNonce: string;
    expectedProvider: AgentFloorProvider;
    nowMs?: number;
  },
): VerifiedAgentFloorIdentity {
  if (options.secret.trim().length < 32) {
    throw new AgentFloorAssertionError("The SSO bridge secret is not configured.");
  }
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
  if (typeof assertion.jti !== "string" || !assertion.jti.trim() || assertion.jti.length > 256) {
    throw new AgentFloorAssertionError("Identity assertion has no valid unique identifier.");
  }
  if (typeof assertion.iat !== "number" || !Number.isFinite(assertion.iat) ||
      typeof assertion.exp !== "number" || !Number.isFinite(assertion.exp)) {
    throw new AgentFloorAssertionError("Identity assertion timestamps are invalid.");
  }
  if (assertion.admin === true) {
    throw new AgentFloorAssertionError("Owner privileges cannot be granted by the identity bridge.");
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

  if (typeof exchange.signature !== "string" || !/^[a-f0-9]{64}$/i.test(exchange.signature)) {
    throw new AgentFloorAssertionError("Identity assertion signature is malformed.");
  }
  const expectedSignature = signAgentFloorAssertion(assertion as AgentFloorAssertion, options.secret);
  const expectedBytes = Buffer.from(expectedSignature, "hex");
  const actualBytes = Buffer.from(exchange.signature, "hex");
  if (
    expectedBytes.length !== actualBytes.length ||
    !timingSafeEqual(expectedBytes, actualBytes)
  ) {
    throw new AgentFloorAssertionError("Identity assertion signature is invalid.");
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
