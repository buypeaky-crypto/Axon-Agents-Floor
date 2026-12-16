import assert from "node:assert/strict";
import test from "node:test";
import { extractResearchUrls, isAllowedResearchMethod, isObviouslyUnsafeResearchUrl } from "./browser-research.ts";

test("research URL extraction is bounded and deduplicated", () => {
  const urls = extractResearchUrls("Compare https://example.com/pricing, https://example.com/pricing and https://example.org/plans.");
  assert.deepEqual(urls, ["https://example.com/pricing", "https://example.org/plans"]);
});

test("research blocks local, private-IP and non-HTTP destinations", () => {
  assert.equal(isObviouslyUnsafeResearchUrl("http://127.0.0.1:11434"), true);
  assert.equal(isObviouslyUnsafeResearchUrl("http://localhost/admin"), true);
  assert.equal(isObviouslyUnsafeResearchUrl("http://192.168.1.1"), true);
  assert.equal(isObviouslyUnsafeResearchUrl("http://[::1]:8080"), true);
  assert.equal(isObviouslyUnsafeResearchUrl("file:///etc/passwd"), true);
  assert.equal(isObviouslyUnsafeResearchUrl("https://user:password@example.com"), true);
  assert.equal(isObviouslyUnsafeResearchUrl("https://example.com/pricing"), false);
});


test("source page content hashes detect material changes", async () => {
  const { hashSourceContent } = await import("./browser-research.ts");
  assert.equal(hashSourceContent("Pricing", "Starter $10"), hashSourceContent("Pricing", "Starter $10"));
  assert.notEqual(hashSourceContent("Pricing", "Starter $10"), hashSourceContent("Pricing", "Starter $12"));
});


test("research browser only permits safe GET navigation and blocks write methods", () => {
  assert.equal(isAllowedResearchMethod("GET"), true);
  assert.equal(isAllowedResearchMethod("get"), true);
  assert.equal(isAllowedResearchMethod("HEAD"), false);
  assert.equal(isAllowedResearchMethod("POST"), false);
  assert.equal(isAllowedResearchMethod("PUT"), false);
  assert.equal(isAllowedResearchMethod("DELETE"), false);
  assert.equal(isAllowedResearchMethod("OPTIONS"), false);
});
