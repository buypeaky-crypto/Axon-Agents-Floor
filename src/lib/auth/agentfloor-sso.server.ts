import { createAuthEndpoint } from "better-auth/api";
import { getSignedCookie, parseSetCookieHeader, setSessionCookie } from "better-auth/cookies";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import type { BetterAuthPlugin } from "better-auth";
import { randomBytes, createHash } from "node:crypto";
import { z } from "zod";
import {
  AGENTFLOOR_ISSUER,
  AXON_AUDIENCE,
  verifyAgentFloorExchange,
  type AgentFloorProvider,
} from "./agentfloor-sso.shared.ts";

const LOG = "[agentfloor-sso]";
const AGENTFLOOR_ORIGIN = AGENTFLOOR_ISSUER;
const FLOW_COOKIE = "__Host-axon-agentfloor-flow";
const FLOW_TTL_SECONDS = 300;
const CALLBACK_PATH = "/api/auth/agentfloor/callback";
const SESSION_PROVIDER_ID = {
  google: "agentfloor-google",
  x: "agentfloor-x",
} as const;

type FlowState = {
  state: string;
  nonce: string;
  provider: AgentFloorProvider;
  redirectTo: string;
  createdAt: number;
};

type AgentFloorAccount = Parameters<typeof handleOAuthUserInfo>[1]["account"];

function safeReturnTo(value: string | undefined): string {
  if (!value) return "/";
  try {
    const url = new URL(value, AXON_AUDIENCE);
    if (url.origin !== AXON_AUDIENCE || url.username || url.password) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

async function writeSignedFlowCookie(
  ctx: Parameters<Parameters<typeof createAuthEndpoint>[1]>[0],
  flow: FlowState,
): Promise<void> {
  const attributes = {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "lax" as const,
    maxAge: FLOW_TTL_SECONDS,
  };
  const value = JSON.stringify(flow);
  const setCookie = await ctx.setSignedCookie(
    FLOW_COOKIE,
    value,
    ctx.context.secret,
    attributes,
  );
  const cookieValue = parseSetCookieHeader(setCookie).get(FLOW_COOKIE)?.value;
  if (!cookieValue) throw new Error("Could not sign AgentFloor flow state.");

  const { setCookie: setTanStackCookie } = await import("@tanstack/react-start/server");
  setTanStackCookie(FLOW_COOKIE, cookieValue, attributes);
  ctx.context.responseHeaders?.append("set-cookie", setCookie);
}

async function clearFlowCookie(
  ctx: Parameters<Parameters<typeof createAuthEndpoint>[1]>[0],
): Promise<void> {
  const attributes = {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "lax" as const,
    maxAge: 0,
  };
  const { setCookie } = await import("@tanstack/react-start/server");
  setCookie(FLOW_COOKIE, "", attributes);
  ctx.context.responseHeaders?.append(
    "set-cookie",
    `${FLOW_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  );
}

async function emitSessionCookie(
  ctx: Parameters<Parameters<typeof createAuthEndpoint>[1]>[0],
  sessionToken: string,
): Promise<void> {
  const cookie = ctx.context.authCookies.sessionToken;
  const maxAge = ctx.context.sessionConfig.expiresIn;
  const attributes = { ...cookie.attributes, maxAge };
  const signedCookie = await ctx.setSignedCookie(
    cookie.name,
    sessionToken,
    ctx.context.secret,
    attributes,
  );
  const value = parseSetCookieHeader(signedCookie).get(cookie.name)?.value;
  if (!value) throw new Error("Better Auth did not produce a session cookie.");

  const { setCookie } = await import("@tanstack/react-start/server");
  setCookie(cookie.name, value, {
    path: attributes.path ?? "/",
    httpOnly: attributes.httpOnly ?? true,
    secure: attributes.secure ?? true,
    sameSite: (attributes.sameSite as "lax" | "strict" | "none") ?? "lax",
    maxAge: typeof maxAge === "number" ? maxAge : undefined,
  });
  ctx.context.responseHeaders?.append("set-cookie", signedCookie);

  // Expire any cached session payload from a previous account. It is signed
  // against the previous session token and must not survive an identity swap.
  const sessionData = ctx.context.authCookies.sessionData;
  const sessionDataAttributes = sessionData.attributes;
  setCookie(sessionData.name, "", {
    path: sessionDataAttributes.path ?? "/",
    httpOnly: true,
    secure: sessionDataAttributes.secure ?? true,
    sameSite: "lax",
    maxAge: 0,
  });
  ctx.context.responseHeaders?.append(
    "set-cookie",
    `${sessionData.name}=; Path=${sessionDataAttributes.path ?? "/"}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  );
}

function errorRedirect(ctx: { redirect: (url: string) => Response }, code: string): never {
  throw ctx.redirect(`/login?error=${encodeURIComponent(code)}`);
}

async function exchangeCode(
  code: string,
  secret: string,
): Promise<unknown> {
  const response = await fetch(`${AGENTFLOOR_ORIGIN}/api/sso/axon/exchange`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ code }),
    signal: AbortSignal.timeout(12_000),
    cache: "no-store",
    redirect: "error",
  });

  const body = await response.text();
  if (!response.ok) {
    console.error(`${LOG} exchange rejected`, { status: response.status });
    throw new Error("AgentFloor code exchange failed.");
  }
  if (body.length > 16_384) throw new Error("AgentFloor exchange response is too large.");
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new Error("AgentFloor exchange returned invalid JSON.");
  }
}

function syntheticEmail(provider: AgentFloorProvider, subject: string): string {
  const digest = createHash("sha256").update(`${provider}:${subject}`).digest("hex").slice(0, 32);
  return `${provider}-${digest}@sso.axon.invalid`;
}

export function agentFloorSso(): BetterAuthPlugin {
  return {
    id: "axon-agentfloor-sso",
    endpoints: {
      start: createAuthEndpoint(
        "/agentfloor/start",
        {
          method: "GET",
          query: z.object({
            provider: z.enum(["google", "x"]),
            callbackURL: z.string().optional(),
          }),
          metadata: {
            openapi: {
              summary: "Start AgentFloor-backed Google or X sign-in",
              description: "Creates a short-lived state/nonce and redirects to AgentFloor.",
            },
          },
        },
        async (ctx) => {
          const secret = process.env.AXON_SSO_BRIDGE_SECRET?.trim();
          if (!secret || secret.length < 32) {
            console.error(`${LOG} AXON_SSO_BRIDGE_SECRET is not configured`);
            errorRedirect(ctx, "sso_not_configured");
          }

          const provider = ctx.query.provider;
          const flow: FlowState = {
            state: randomBytes(32).toString("hex"),
            nonce: randomBytes(32).toString("hex"),
            provider,
            redirectTo: safeReturnTo(ctx.query.callbackURL),
            createdAt: Date.now(),
          };
          await writeSignedFlowCookie(ctx, flow);

          const url = new URL(`${AGENTFLOOR_ORIGIN}/api/sso/axon/start`);
          url.searchParams.set("provider", provider);
          url.searchParams.set("state", flow.state);
          url.searchParams.set("nonce", flow.nonce);
          // This is the only permitted browser redirect target from AgentFloor.
          url.searchParams.set("redirect_uri", `${AXON_AUDIENCE}${CALLBACK_PATH}`);
          throw ctx.redirect(url.toString());
        },
      ),

      callback: createAuthEndpoint(
        "/agentfloor/callback",
        {
          method: "GET",
          query: z.object({
            code: z.string().optional(),
            state: z.string().optional(),
            error: z.string().optional(),
          }),
          metadata: {
            openapi: {
              summary: "Complete AgentFloor-backed Google or X sign-in",
              description: "Redeems a one-time AgentFloor code and establishes an Axon session.",
            },
          },
        },
        async (ctx) => {
          const flowValue = await getSignedCookie(ctx, FLOW_COOKIE);
          if (!flowValue) errorRedirect(ctx, "sso_state_missing");

          let flow: FlowState;
          try {
            flow = JSON.parse(flowValue) as FlowState;
          } catch {
            await clearFlowCookie(ctx);
            errorRedirect(ctx, "sso_state_invalid");
          }

          const isValidFlow =
            typeof flow.state === "string" &&
            typeof flow.nonce === "string" &&
            (flow.provider === "google" || flow.provider === "x") &&
            typeof flow.redirectTo === "string" &&
            typeof flow.createdAt === "number" &&
            Date.now() - flow.createdAt <= FLOW_TTL_SECONDS * 1000 &&
            Date.now() >= flow.createdAt;
          if (!isValidFlow || !ctx.query.state || ctx.query.state !== flow.state) {
            await clearFlowCookie(ctx);
            errorRedirect(ctx, "sso_state_invalid");
          }
          if (ctx.query.error || !ctx.query.code) {
            await clearFlowCookie(ctx);
            errorRedirect(ctx, "sso_provider_cancelled");
          }

          const secret = process.env.AXON_SSO_BRIDGE_SECRET?.trim();
          if (!secret || secret.length < 32) {
            await clearFlowCookie(ctx);
            errorRedirect(ctx, "sso_not_configured");
          }

          try {
            const exchange = await exchangeCode(ctx.query.code, secret);
            const identity = verifyAgentFloorExchange(exchange, {
              secret,
              expectedNonce: flow.nonce,
              expectedProvider: flow.provider,
            });

            const userEmail = identity.emailVerified && identity.email
              ? identity.email
              : syntheticEmail(identity.provider, identity.subject);
            const result = await handleOAuthUserInfo(ctx, {
              userInfo: {
                id: identity.subject,
                email: userEmail,
                name: identity.name,
                image: undefined,
                emailVerified: identity.emailVerified,
              },
              account: {
                providerId: SESSION_PROVIDER_ID[identity.provider],
                issuer: AGENTFLOOR_ISSUER,
                accountId: identity.subject,
              } as AgentFloorAccount,
            });

            if (result.error || !result.data) {
              console.error(`${LOG} Better Auth account resolution failed`, {
                error: result.error ?? "missing session data",
                provider: identity.provider,
              });
              throw new Error("Could not create the Axon account session.");
            }

            await setSessionCookie(ctx, result.data);
            await emitSessionCookie(ctx, result.data.session.token);
            await clearFlowCookie(ctx);
            throw ctx.redirect(flow.redirectTo);
          } catch (error) {
            await clearFlowCookie(ctx);
            console.error(`${LOG} callback failed`, {
              message: error instanceof Error ? error.message : "unknown error",
            });
            errorRedirect(ctx, "sso_exchange_failed");
          }
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
