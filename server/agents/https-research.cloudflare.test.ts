import assert from "node:assert/strict";
import test from "node:test";
import { fetchApprovedPublicPages } from "./https-research.cloudflare.ts";

test("Cloudflare public research fails closed until pinned egress exists", async () => {
  await assert.rejects(
    fetchApprovedPublicPages(["https://example.com/page"], ["example.com"]),
    /DNS-pinned egress/,
  );
});
