import assert from "node:assert/strict";
import test from "node:test";
import { fetchApprovedPublicPages, createPinnedLookup } from "./https-research.ts";

const PUBLIC = [{ address: "93.184.216.34", family: 4 as const }];

test("fetches only exact allowlisted HTTPS hosts and pins the resolved public address", async () => {
  const calls: string[] = [];
  const output = await fetchApprovedPublicPages(
    ["https://docs.example.com/guide"],
    ["docs.example.com"],
    {
      resolve: async () => PUBLIC,
      request: async (url, lookup) => {
        calls.push(url.href);
        await new Promise<void>((resolve, reject) => {
          lookup(url.hostname, {}, (error, address) => {
            if (error) reject(error);
            else {
              assert.equal(address, "93.184.216.34");
              resolve();
            }
          });
        });
        return {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: "<html><head><title>Docs Guide</title></head><body><h1>Welcome</h1><p>Approved text &amp; facts.</p><script>secret()</script></body></html>",
        };
      },
      now: () => new Date("2026-12-18T00:00:00.000Z"),
    },
  );
  assert.deepEqual(calls, ["https://docs.example.com/guide"]);
  assert.match(output, /Title: Docs Guide/);
  assert.match(output, /Approved text & facts/);
  assert.doesNotMatch(output, /secret\(\)/);
});

test("rejects non-HTTPS, unapproved hosts, and private DNS answers before connecting", async () => {
  let requests = 0;
  const request = async () => {
    requests += 1;
    return { status: 200, headers: { "content-type": "text/plain" }, body: "unexpected" };
  };
  await assert.rejects(
    fetchApprovedPublicPages(["http://docs.example.com/"], ["docs.example.com"], { resolve: async () => PUBLIC, request }),
    /HTTPS URLs only/,
  );
  await assert.rejects(
    fetchApprovedPublicPages(["https://other.example.com/"], ["docs.example.com"], { resolve: async () => PUBLIC, request }),
    /not approved/,
  );
  await assert.rejects(
    fetchApprovedPublicPages(["https://docs.example.com/"], ["docs.example.com"], {
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
      request,
    }),
    /public network address/,
  );
  assert.equal(requests, 0);
});

test("redirects are revalidated against the tenant host allowlist", async () => {
  let calls = 0;
  await assert.rejects(
    fetchApprovedPublicPages(["https://docs.example.com/start"], ["docs.example.com"], {
      resolve: async () => PUBLIC,
      request: async () => {
        calls += 1;
        return {
          status: 302,
          headers: { location: "https://outside.example.org/redirected" },
          body: "",
        };
      },
    }),
    /not approved/,
  );
  assert.equal(calls, 1);
});

test("redirects to another approved hostname are independently DNS-pinned", async () => {
  const resolved: string[] = [];
  const requested: string[] = [];
  const output = await fetchApprovedPublicPages(
    ["https://docs.example.com/start"],
    ["docs.example.com", "help.example.com"],
    {
      resolve: async (hostname) => {
        resolved.push(hostname);
        return PUBLIC;
      },
      request: async (url) => {
        requested.push(url.hostname);
        return url.hostname === "docs.example.com"
          ? { status: 302, headers: { location: "https://help.example.com/final" }, body: "" }
          : { status: 200, headers: { "content-type": "text/plain" }, body: "Final page content." };
      },
    },
  );
  assert.deepEqual(resolved, ["docs.example.com", "help.example.com"]);
  assert.deepEqual(requested, ["docs.example.com", "help.example.com"]);
  assert.match(output, /Final page content/);
});

test("creates a pinned lookup only from public IP addresses", async () => {
  assert.throws(() => createPinnedLookup([{ address: "10.0.0.1", family: 4 }]), /public DNS address/);
});
