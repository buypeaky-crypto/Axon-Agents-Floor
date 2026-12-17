import assert from "node:assert/strict";
import test from "node:test";
import { isFirecrawlEnabled, scrapeWithFirecrawl } from "./firecrawl.ts";

test("Firecrawl requires both the feature flag and API key", () => {
  assert.equal(isFirecrawlEnabled({}), false);
  assert.equal(isFirecrawlEnabled({ FIRECRAWL_ENABLED: "true" }), false);
  assert.equal(isFirecrawlEnabled({ FIRECRAWL_API_KEY: "secret" }), false);
  assert.equal(isFirecrawlEnabled({ FIRECRAWL_ENABLED: "true", FIRECRAWL_API_KEY: "secret" }), true);
});

test("disabled Firecrawl never calls the provider", async () => {
  let calls = 0;
  await assert.rejects(scrapeWithFirecrawl("https://docs.example.com", {
    allowedHosts: ["docs.example.com"], env: {},
    fetcher: async () => { calls += 1; return new Response("{}"); },
    publicUrlCheck: async () => true,
  }), /disabled/);
  assert.equal(calls, 0);
});

test("Firecrawl rejects HTTP, private, and ungranted hosts before calling the provider", async () => {
  let calls = 0;
  const options = {
    allowedHosts: ["docs.example.com"],
    env: { FIRECRAWL_ENABLED: "true", FIRECRAWL_API_KEY: "test-secret" },
    fetcher: async () => { calls += 1; return new Response("{}"); },
    publicUrlCheck: async () => false,
  };
  await assert.rejects(scrapeWithFirecrawl("http://docs.example.com", options), /HTTPS/);
  await assert.rejects(scrapeWithFirecrawl("https://docs.example.com", options), /private/);
  await assert.rejects(scrapeWithFirecrawl("https://other.example.com", options), /not approved/);
  assert.equal(calls, 0);
});

test("Firecrawl returns bounded Markdown after validating the final URL", async () => {
  const result = await scrapeWithFirecrawl("https://docs.example.com/guide", {
    allowedHosts: ["docs.example.com"],
    env: { FIRECRAWL_ENABLED: "true", FIRECRAWL_API_KEY: "test-secret" },
    publicUrlCheck: async () => true,
    fetcher: async (url, init) => {
      assert.equal(url, "https://api.firecrawl.dev/v2/scrape");
      assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer test-secret");
      return new Response(JSON.stringify({
        success: true,
        data: { markdown: "# Guide\nUseful content", metadata: { sourceURL: "https://docs.example.com/guide", title: "Guide" } },
      }), { status: 200 });
    },
  });
  assert.equal(result.title, "Guide");
  assert.match(result.markdown, /Useful content/);
});
