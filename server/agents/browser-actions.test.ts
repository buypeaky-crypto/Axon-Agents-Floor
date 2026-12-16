import assert from "node:assert/strict";
import test from "node:test";
import { assertApprovedPublicBrowserUrl } from "./browser-actions.ts";

const publicHost = async () => true;

test("browser URL validation allows only an explicitly approved exact hostname", async () => {
  assert.equal(
    await assertApprovedPublicBrowserUrl(
      "https://docs.example.com/guide",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    "https://docs.example.com/guide",
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl("https://sub.docs.example.com/guide", ["docs.example.com"], ["/guide"], publicHost),
    /not approved/,
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl("https://docs.example.com.attacker.test/guide", ["docs.example.com"], ["/guide"], publicHost),
    /not approved/,
  );
});

test("browser URL validation rejects local destinations, credentials and non-HTTP schemes", async () => {
  for (const url of [
    "http://127.0.0.1:8080/",
    "http://localhost/",
    "http://192.168.1.2/",
    "file:///etc/passwd",
    "https://user:password@docs.example.com/",
  ]) {
    await assert.rejects(
      assertApprovedPublicBrowserUrl(url, ["docs.example.com", "127.0.0.1", "localhost"], ["/"], publicHost),
    );
  }
});

test("browser URL validation rejects non-standard ports and wildcard host grants", async () => {
  await assert.rejects(
    assertApprovedPublicBrowserUrl("https://docs.example.com:8443/guide", ["docs.example.com"], ["/guide"], publicHost),
    /standard ports/,
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl("https://docs.example.com/guide", ["*.example.com"], ["/guide"], publicHost),
    /not approved/,
  );
});

test("browser URL validation requires a public DNS result, not just a matching hostname", async () => {
  await assert.rejects(
    assertApprovedPublicBrowserUrl(
      "https://docs.example.com/",
      ["docs.example.com"],
      ["/"],
      async () => false,
    ),
    /public IP addresses/,
  );
});


test("browser URL validation also requires explicit path-prefix approval", async () => {
  assert.equal(
    await assertApprovedPublicBrowserUrl(
      "https://docs.example.com/guide/start",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    "https://docs.example.com/guide/start",
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl(
      "https://docs.example.com/admin",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    /path is not approved/,
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl(
      "https://docs.example.com/guide-old",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    /path is not approved/,
  );
});

test("browser URL validation rejects encoded path traversal", async () => {
  await assert.rejects(
    assertApprovedPublicBrowserUrl(
      "https://docs.example.com/guide%2f..%2fadmin",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    /traversal/,
  );
});
