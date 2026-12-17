import { auth } from "@/lib/auth/server";
import { loadSigningKey, publicJwks } from "@/lib/server/axon-sso-key.server";
import { getSql, type Sql } from "@/lib/db";
import {
  AGENTFLOOR_ISSUER,
  AGENTFLOOR_SIGNING_KID,
  AXON_CALLBACK,
  STATE_TTL_MS,
  assertionFromRecord,
  bridgeIssuerRequest,
  bridgeProvider,
  grokProviderId,
  identityFromAccount,
  issueCode,
  secretsMatch,
  sha256,
  signAssertion,
  signEd25519Assertion,
  validHandshake,
  validS256Challenge,
  validState,
  s256Challenge,
  type BridgeAssertion,
  type CodeRecord,
} from "@/lib/sso/axon-bridge";

function bridgeSecret(): string | null {
  const secret = process.env.AXON_SSO_BRIDGE_SECRET?.trim();
  if (!secret || secret.length < 32) return null;
  return secret;
}

export function bridgeHostAllowed(request: Request): boolean {
  let configuredHost: string | null = null;
  const configured = process.env.BETTER_AUTH_URL?.trim();
  if (configured) {
    try {
      configuredHost = new URL(configured).hostname;
    } catch {
      configuredHost = null;
    }
  }
  return bridgeIssuerRequest({
    urlHost: new URL(request.url).hostname,
    headerHost: request.headers.get("host"),
    forwardedHost: request.headers.get("x-forwarded-host"),
    configuredHost,
    allowLocal: process.env.AXON_SSO_ALLOW_LOCAL === "true",
  });
}

function json(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

export async function startAxonSso(request: Request): Promise<Response> {
  if (!bridgeHostAllowed(request)) return json(404, { error: "not_found" });
  const url = new URL(request.url);
  const provider = bridgeProvider(url.searchParams.get("provider"));
  const state = url.searchParams.get("state");
  const nonce = url.searchParams.get("nonce");
  const challenge = url.searchParams.get("code_challenge");
  const method = url.searchParams.get("code_challenge_method");
  if (!provider || !validHandshake(state, nonce) || method !== "S256" || !validS256Challenge(challenge)) {
    return json(400, { error: "invalid_request" });
  }
  const sql = await getSql();
  const expires = new Date(Date.now() + STATE_TTL_MS);
  await sql`
    insert into axon_sso_pending (state_hash, nonce_hash, provider, redirect_uri, expires_at, code_challenge)
    values (${sha256(state!)}, ${sha256(nonce!)}, ${provider}, ${AXON_CALLBACK}, ${expires}, ${challenge})
    on conflict (state_hash) do nothing
  `;
  const back = new URL("/api/sso/axon/callback", AGENTFLOOR_ISSUER);
  back.searchParams.set("state", state!);
  const apiRes = await auth.api.signInWithOAuth2({
    body: {
      providerId: grokProviderId(provider),
      callbackURL: back.toString(),
      errorCallbackURL: back.toString(),
    },
    headers: request.headers,
    asResponse: true,
  });
  if (!apiRes.ok) return json(502, { error: "oauth_unavailable" });
  const body = (await apiRes.json().catch(() => null)) as { url?: string } | null;
  if (!body?.url) return json(502, { error: "oauth_unavailable" });
  const headers = new Headers({ location: body.url, "cache-control": "no-store" });
  for (const cookie of apiRes.headers.getSetCookie()) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

export async function finishAxonSso(request: Request): Promise<Response> {
  if (!bridgeHostAllowed(request)) return json(404, { error: "not_found" });
  const state = new URL(request.url).searchParams.get("state") ?? "";
  const fail = (error: string) => {
    const dest = new URL(AXON_CALLBACK);
    dest.searchParams.set("error", error);
    if (validState(state)) dest.searchParams.set("state", state);
    return new Response(null, { status: 302, headers: { location: dest.toString(), "cache-control": "no-store" } });
  };
  if (!validState(state)) return fail("invalid_request");
  const sql = await getSql();
  const pending = await sql<{ provider: string; nonce_hash: string; code_challenge: string | null }>`
    update axon_sso_pending
    set used_at = now()
    where state_hash = ${sha256(state)}
      and used_at is null
      and expires_at > now()
    returning provider, nonce_hash, code_challenge
  `;
  const row = pending[0];
  const provider = bridgeProvider(row?.provider ?? null);
  if (!row || !provider || !validS256Challenge(row.code_challenge)) return fail("invalid_request");
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id) return fail("login_required");
  const accounts = await sql.query<{ account_id: string }>(
    `select "accountId" as account_id from "account" where "userId" = $1 and "providerId" = $2 limit 1`,
    [session.user.id, grokProviderId(provider)],
  );
  const identity = identityFromAccount({
    provider,
    accountId: accounts[0]?.account_id,
    email: session.user.email,
    emailVerified: session.user.emailVerified === true,
    name: session.user.name,
  });
  if (!identity.ok) return fail("invalid_identity");
  const nonceHash = row.nonce_hash;
  const issued = issueCode({
    identity: identity.identity,
    state,
    nonce: "stored-separately",
    now: Date.now(),
  });
  issued.record.nonceHash = nonceHash;
  await insertCode(sql, issued.record, row.code_challenge);
  const dest = new URL(AXON_CALLBACK);
  dest.searchParams.set("code", issued.code);
  dest.searchParams.set("state", state);
  return new Response(null, {
    status: 302,
    headers: { location: dest.toString(), "cache-control": "no-store" },
  });
}

async function insertCode(sql: Sql, record: CodeRecord, codeChallenge: string): Promise<void> {
  await sql`
    insert into axon_sso_codes (
      code_hash, provider, subject, email, email_verified, name,
      state_hash, nonce_hash, redirect_uri, jti, expires_at, code_challenge
    ) values (
      ${record.codeHash}, ${record.provider}, ${record.subject}, ${record.email},
      ${record.emailVerified}, ${record.name}, ${record.stateHash}, ${record.nonceHash},
      ${record.redirectUri}, ${record.jti}, ${new Date(record.expiresAt)}, ${codeChallenge}
    )
  `;
}

export async function exchangeAxonSso(request: Request): Promise<Response> {
  if (!bridgeHostAllowed(request)) return json(404, { error: "not_found" });
  const secret = bridgeSecret();
  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (secret && !secretsMatch(presented, secret)) return json(401, { error: "invalid_grant" });
  let body: {
    code?: string;
    state?: string;
    nonce?: string;
    code_verifier?: string;
    redirect_uri?: string;
    audience?: string;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json(400, { error: "invalid_request" });
  }
  const challenge = body.code_verifier ? s256Challenge(body.code_verifier) : null;
  if (body.redirect_uri !== AXON_CALLBACK || body.audience !== "https://axon.velmmotions.me" || !challenge) {
    return json(400, { error: "invalid_grant" });
  }
  if (!body.code || !body.state || !body.nonce) return json(400, { error: "invalid_request" });
  const sql = await getSql();
  const rows = await sql<{
    provider: "google" | "x";
    subject: string;
    email: string | null;
    email_verified: boolean;
    name: string | null;
    state_hash: string;
    nonce_hash: string;
    redirect_uri: string;
    jti: string;
    expires_at: string | Date;
  }>`
    update axon_sso_codes
    set used_at = now()
    where code_hash = ${sha256(body.code)}
      and used_at is null
      and expires_at > now()
      and state_hash = ${sha256(body.state)}
      and nonce_hash = ${sha256(body.nonce)}
      and redirect_uri = ${AXON_CALLBACK}
      and code_challenge = ${challenge}
    returning provider, subject, email, email_verified, name, state_hash, nonce_hash, redirect_uri, jti, expires_at
  `;
  const row = rows[0];
  if (!row || (row.provider !== "google" && row.provider !== "x")) return json(401, { error: "invalid_grant" });
  const expiresAt = new Date(row.expires_at).getTime();
  const record: CodeRecord = {
    codeHash: sha256(body.code),
    provider: row.provider,
    subject: row.subject,
    email: row.email,
    emailVerified: row.email_verified === true,
    name: row.name,
    stateHash: row.state_hash,
    nonceHash: row.nonce_hash,
    redirectUri: row.redirect_uri,
    jti: row.jti,
    expiresAt,
    usedAt: Date.now(),
  };
  const assertion: BridgeAssertion = assertionFromRecord(record, body.nonce, Date.now());
  assertion.admin = false;
  if (secret) {
    return json(200, {
      assertion,
      signature: signAssertion(assertion, secret),
      issuer: AGENTFLOOR_ISSUER,
      algorithm: "HS256",
    });
  }
  const { privatePem } = await loadSigningKey();
  return json(200, {
    assertion,
    signature: signEd25519Assertion(assertion, privatePem),
    issuer: AGENTFLOOR_ISSUER,
    algorithm: "EdDSA",
    kid: AGENTFLOOR_SIGNING_KID,
  });
}

export async function publicSigningKeys(request: Request): Promise<Response> {
  if (!bridgeHostAllowed(request)) return json(404, { error: "not_found" });
  try {
    return Response.json(await publicJwks(), {
      headers: { "cache-control": "no-store" },
    });
  } catch {
    return json(503, { error: "key_unavailable" });
  }
}
