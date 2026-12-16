export interface HostedInferenceConfig {
  provider: "openrouter";
  model: string;
  chatCompletionsUrl: string;
  headers: Record<string, string>;
}

const OPENROUTER_FREE_ROUTE = "openrouter/free";
const OPENROUTER_CHAT_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";

/**
 * Configure hosted inference without permitting a paid model route.
 * OpenRouter's Free Models Router chooses only free models and filters for
 * requested capabilities such as tool calling.
 */
export function getOpenRouterFreeConfig(
  env: Record<string, string | undefined> = process.env,
): HostedInferenceConfig {
  const apiKey = env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("OpenRouter API key is missing. Set OPENROUTER_API_KEY before using hosted inference.");
  }

  const model = (env.AXON_OPENROUTER_MODEL || OPENROUTER_FREE_ROUTE).trim();
  const isFreeRoute = model === OPENROUTER_FREE_ROUTE;
  const isExplicitFreeVariant = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+:free$/.test(model);
  if (!isFreeRoute && !isExplicitFreeVariant) {
    throw new Error(
      "Axon hosted free mode permits only openrouter/free or an OpenRouter model ID ending in :free. Paid model routes are blocked.",
    );
  }

  return {
    provider: "openrouter",
    model,
    chatCompletionsUrl: OPENROUTER_CHAT_COMPLETIONS_URL,
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
      "X-Title": "Axon Agents",
    },
  };
}
