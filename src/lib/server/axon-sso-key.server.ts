import { generateKeyPairSync } from "node:crypto";
import { getSql } from "@/lib/db";
import { AGENTFLOOR_SIGNING_KID, ed25519JwkSet, type AgentFloorPublicJwk } from "@/lib/sso/axon-bridge";

type StoredKey = { public_jwk: string; private_pem: string };

export async function loadSigningKey(): Promise<{ jwk: AgentFloorPublicJwk; privatePem: string }> {
  const sql = await getSql();
  const existing = await sql<StoredKey>`
    select public_jwk, private_pem from axon_sso_signing_key where kid = ${AGENTFLOOR_SIGNING_KID} limit 1
  `;
  const row = existing[0] ?? (await createSigningKey());
  const parsed = JSON.parse(row.public_jwk) as AgentFloorPublicJwk;
  if (parsed.kid !== AGENTFLOOR_SIGNING_KID || parsed.kty !== "OKP" || !parsed.x) {
    throw new Error("AgentFloor signing key is malformed.");
  }
  return { jwk: parsed, privatePem: row.private_pem };
}

async function createSigningKey(): Promise<StoredKey> {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const exported = publicKey.export({ format: "jwk" }) as { x?: string };
  if (!exported.x) throw new Error("Ed25519 public key export failed.");
  const jwk = ed25519JwkSet(exported.x).keys[0];
  const privatePem = privateKey.export({ format: "pem", type: "pkcs8" });
  if (typeof privatePem !== "string") throw new Error("Ed25519 private key export failed.");
  const sql = await getSql();
  await sql`
    insert into axon_sso_signing_key (kid, public_jwk, private_pem)
    values (${AGENTFLOOR_SIGNING_KID}, ${JSON.stringify(jwk)}, ${privatePem})
    on conflict (kid) do nothing
  `;
  const stored = await sql<StoredKey>`
    select public_jwk, private_pem from axon_sso_signing_key where kid = ${AGENTFLOOR_SIGNING_KID} limit 1
  `;
  const row = stored[0];
  if (!row) throw new Error("AgentFloor signing key was not stored.");
  return row;
}

export async function publicJwks(): Promise<{ keys: [AgentFloorPublicJwk] }> {
  const { jwk } = await loadSigningKey();
  return { keys: [jwk] };
}
