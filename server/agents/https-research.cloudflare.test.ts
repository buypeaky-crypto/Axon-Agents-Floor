import assert from "node:assert/strict";
import test from "node:test";
import { fetchApprovedPublicPages } from "./https-research.cloudflare.ts";

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("Cloudflare research fetch extracts an approved HTML page", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    assert.equal(new URL(String(input)).hostname, "docs.example.com");
    return new Response("<html><head><title>Docs</title></head><body><p>Useful evidence</p></body></html>", {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }) as typeof fetch;

  const result = await fetchApprovedPublicPages(
    ["https://docs.example.com/guide"],
    ["docs.example.com"],
    { now: () => new Date("2026-12-18T12:00:00.000Z") },
  );
  assert.match(result, /Title: Docs/);
  assert.match(result, /Useful evidence/);
  assert.match(result, /Retrieved at: 2026-12-18T12:00:00.000Z/);
});

test("Cloudflare research rejects redirects outside the exact host allowlist", async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(null, {
      status: 302,
      headers: { location: "https://not-approved.example/private" },
    });
  }) as typeof fetch;

  await assert.rejects(
    fetchApprovedPublicPages(["https://docs.example.com/guide"], ["docs.example.com"]),
    /not approved for this tenant/,
  );
  assert.equal(calls, 1);
});

test("Cloudflare research rejects IP literal destinations", async () => {
  await assert.rejects(
    fetchApprovedPublicPages(["https://127.0.0.1/"], ["127.0.0.1"]),
    /HTTPS hostnames only/,
  );
});

test("Cloudflare research enforces the response-size limit", async () => {
  globalThis.fetch = (async () => new Response("x".repeat(350_001), {
    status: 200,
    headers: { "content-type": "text/plain" },
  })) as typeof fetch;

  await assert.rejects(
    fetchApprovedPublicPages(["https://docs.example.com/large"], ["docs.example.com"]),
    /350 KB response limit/,
  );
});
