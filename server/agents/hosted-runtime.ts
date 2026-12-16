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


/** Output budget for hosted inference; protects reasoning models from the old 1,400-token default. */
export function getOpenRouterMaxTokens(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.AXON_MODEL_MAX_TOKENS?.trim();
  if (!raw) return 8192;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 512 || parsed > 32768) {
    throw new Error("AXON_MODEL_MAX_TOKENS must be an integer between 512 and 32768.");
  }
  return parsed;
}

type OpenRouterResponseShape = {
  id?: string;
  model?: string;
  error?: { message?: string; code?: number };
  choices?: Array<{
    finish_reason?: string | null;
    error?: { message?: string; code?: number };
  }>;
  usage?: {
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
};

/** Produce useful, content-safe diagnostics for a successful HTTP response with no assistant text. */
export function describeEmptyOpenRouterCompletion(payload: unknown, maxTokens: number): string {
  const response = payload && typeof payload === "object"
    ? payload as OpenRouterResponseShape
    : {};
  const choice = response.choices?.[0];
  const providerError = response.error?.message || choice?.error?.message;
  if (providerError) {
    const code = response.error?.code ?? choice?.error?.code;
    return "OpenRouter reported an in-generation error" +
      (code ? " (code " + code + ")" : "") + ": " + providerError;
  }

  const finishReason = choice?.finish_reason || "unknown";
  const completionTokens = response.usage?.completion_tokens;
  const reasoningTokens = response.usage?.completion_tokens_details?.reasoning_tokens;
  const details = [
    response.model ? "model=" + response.model : undefined,
    "finish_reason=" + finishReason,
    completionTokens !== undefined ? "completion_tokens=" + completionTokens : undefined,
    reasoningTokens !== undefined ? "reasoning_tokens=" + reasoningTokens : undefined,
    response.id ? "generation_id=" + response.id : undefined,
  ].filter(Boolean).join(", ");

  if (finishReason === "length") {
    return "OpenRouter returned no assistant text before reaching the output-token limit (" +
      details + "). The previous 1,400-token budget may have been consumed by model reasoning. " +
      "Axon now defaults to " + maxTokens + " hosted output tokens; set AXON_MODEL_MAX_TOKENS to adjust it.";
  }
  return "OpenRouter returned neither assistant text nor a tool call (" + details + "). " +
    "No automatic retry was sent, to avoid consuming more free-tier requests.";
}
