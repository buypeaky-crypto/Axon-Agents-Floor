import assert from "node:assert/strict";
import test from "node:test";
import { getOpenRouterFreeConfig } from "./hosted-runtime.ts";

test("OpenRouter hosted mode defaults to the zero-priced free router", () => {
  const config = getOpenRouterFreeConfig({ OPENROUTER_API_KEY: "sk-or-test" });
  assert.equal(config.provider, "openrouter");
  assert.equal(config.model, "openrouter/free");
  assert.equal(config.chatCompletionsUrl, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(config.headers.Authorization, "Bearer sk-or-test");
});

test("OpenRouter accepts explicit free variants", () => {
  const config = getOpenRouterFreeConfig({
    OPENROUTER_API_KEY: "sk-or-test",
    AXON_OPENROUTER_MODEL: "nvidia/nemotron-3-ultra:free",
  });
  assert.equal(config.model, "nvidia/nemotron-3-ultra:free");
});

test("OpenRouter rejects paid model IDs in hosted free mode", () => {
  assert.throws(
    () => getOpenRouterFreeConfig({
      OPENROUTER_API_KEY: "sk-or-test",
      AXON_OPENROUTER_MODEL: "openai/gpt-4.1",
    }),
    /paid model routes are blocked/i,
  );
});

test("OpenRouter hosted mode requires a server-side API key", () => {
  assert.throws(() => getOpenRouterFreeConfig({}), /OPENROUTER_API_KEY/);
});
