/**
 * Read server environment at request time.
 * A static `process.env.NAME` can be inlined as empty during the Vercel build,
 * which hides a Production secret that exists only at runtime.
 */
export function runtimeProcessEnv(): Record<string, string | undefined> {
  const holder = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return holder.process?.env ?? {};
}

export function readRuntimeEnv(
  name: string,
  env: Record<string, string | undefined> = runtimeProcessEnv(),
): string | undefined {
  const value = env[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export type InferenceDiagnostic = {
  provider: string;
  model: string;
  openrouterKeyPresent: boolean;
  freeRoute: boolean;
  configured: boolean;
  reason: string;
};

const FREE_MODEL = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+:free$/;

export function diagnoseInference(
  env: Record<string, string | undefined> = runtimeProcessEnv(),
): InferenceDiagnostic {
  const onVercel = Boolean(readRuntimeEnv("VERCEL", env));
  const requested = (readRuntimeEnv("AXON_MODEL_PROVIDER", env) || (onVercel ? "openrouter" : "ollama")).toLowerCase();
  const model = readRuntimeEnv("AXON_OPENROUTER_MODEL", env) || "openrouter/free";
  const openrouterKeyPresent = Boolean(readRuntimeEnv("OPENROUTER_API_KEY", env));
  const freeRoute = model === "openrouter/free" || FREE_MODEL.test(model);

  if (requested === "openrouter") {
    if (!openrouterKeyPresent) {
      return {
        provider: requested,
        model,
        openrouterKeyPresent: false,
        freeRoute,
        configured: false,
        reason: "OPENROUTER_API_KEY is missing. Use the OpenRouter free-model route.",
      };
    }
    if (!freeRoute) {
      return {
        provider: requested,
        model,
        openrouterKeyPresent: true,
        freeRoute: false,
        configured: false,
        reason: "AXON_OPENROUTER_MODEL is not a free route. Paid models are blocked.",
      };
    }
    return { provider: requested, model, openrouterKeyPresent: true, freeRoute: true, configured: true, reason: "" };
  }

  if (requested === "ollama") {
    return {
      provider: requested,
      model: readRuntimeEnv("AXON_OLLAMA_MODEL", env) || readRuntimeEnv("OLLAMA_MODEL", env) || "qwen3:4b",
      openrouterKeyPresent,
      freeRoute: false,
      configured: !onVercel,
      reason: onVercel
        ? "The current orchestrator's Ollama adapter is loopback-only. Use OpenRouter Free for Vercel-hosted inference."
        : "",
    };
  }

  return {
    provider: requested,
    model: "unsupported",
    openrouterKeyPresent,
    freeRoute: false,
    configured: false,
    reason: "The VelmBot orchestrator supports only OpenRouter Free or local loopback Ollama at present.",
  };
}

export function quotaExhausted(message: string): boolean {
  return /quota|rate.?limit|insufficient.?credits|402|429/i.test(message);
}
