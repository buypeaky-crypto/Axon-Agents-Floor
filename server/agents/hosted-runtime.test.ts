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


test("OpenRouter hosted output budget defaults above the old low reasoning limit", async () => {
  const { getOpenRouterMaxTokens } = await import("./hosted-runtime.ts");
  assert.equal(getOpenRouterMaxTokens({}), 8192);
  assert.equal(getOpenRouterMaxTokens({ AXON_MODEL_MAX_TOKENS: "4096" }), 4096);
});

test("OpenRouter rejects unsafe or invalid output-token budgets", async () => {
  const { getOpenRouterMaxTokens } = await import("./hosted-runtime.ts");
  assert.throws(() => getOpenRouterMaxTokens({ AXON_MODEL_MAX_TOKENS: "200" }), /512 and 32768/);
  assert.throws(() => getOpenRouterMaxTokens({ AXON_MODEL_MAX_TOKENS: "lots" }), /512 and 32768/);
  assert.throws(() => getOpenRouterMaxTokens({ AXON_MODEL_MAX_TOKENS: "40000" }), /512 and 32768/);
});

test("empty reasoning responses explain the finish reason and token usage", async () => {
  const { describeEmptyOpenRouterCompletion } = await import("./hosted-runtime.ts");
  const message = describeEmptyOpenRouterCompletion({
    id: "gen-test",
    model: "provider/model:free",
    choices: [{ finish_reason: "length" }],
    usage: { completion_tokens: 1400, completion_tokens_details: { reasoning_tokens: 1398 } },
  }, 8192);
  assert.match(message, /finish_reason=length/);
  assert.match(message, /reasoning_tokens=1398/);
  assert.match(message, /defaults to 8192/);
  assert.doesNotMatch(message, /reasoning text|secret content/i);
});

test("embedded OpenRouter errors are surfaced for HTTP 200 responses", async () => {
  const { describeEmptyOpenRouterCompletion } = await import("./hosted-runtime.ts");
  assert.match(
    describeEmptyOpenRouterCompletion({ error: { code: 502, message: "provider unavailable" } }, 8192),
    /code 502.*provider unavailable/i,
  );
});
