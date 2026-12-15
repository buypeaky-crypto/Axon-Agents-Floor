/**
 * Axon's no-paid-provider inference policy.
 * Only models installed in a loopback Ollama instance can run.
 */
export interface LocalOllamaConfig {
  model: string;
  baseUrl: string;
  chatCompletionsUrl: string;
  tagsUrl: string;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function getLocalOllamaConfig(
  modelRoute: string,
  env: Record<string, string | undefined> = process.env,
): LocalOllamaConfig {
  const separator = modelRoute.indexOf(":");
  if (separator < 1 || modelRoute.slice(0, separator) !== "ollama") {
    throw new Error("Axon is in local-only mode. Remote and paid model providers are blocked.");
  }

  const configuredBase = (env.AXON_OLLAMA_BASE_URL || env.OLLAMA_BASE_URL || "http://127.0.0.1:11434").trim();
  let base: URL;
  try {
    base = new URL(configuredBase);
  } catch {
    throw new Error("AXON_OLLAMA_BASE_URL must be a valid URL.");
  }

  if (
    base.protocol !== "http:" ||
    !LOOPBACK_HOSTS.has(base.hostname) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error("Local-only mode permits only an unauthenticated HTTP Ollama endpoint on loopback.");
  }

  const routeModel = modelRoute.slice(separator + 1).trim();
  const model = (env.AXON_OLLAMA_MODEL || env.OLLAMA_MODEL || routeModel || "qwen3:4b").trim();
  if (
    !model ||
    /^(https?:|ollama\.com)/i.test(model) ||
    /(^|[-_:])cloud($|[-_:])/i.test(model)
  ) {
    throw new Error("AXON_OLLAMA_MODEL must identify a locally installed model, not a cloud model.");
  }

  const baseUrl = base.origin.replace(/\/$/, "");
  return {
    model,
    baseUrl,
    chatCompletionsUrl: `${baseUrl}/v1/chat/completions`,
    tagsUrl: `${baseUrl}/api/tags`,
  };
}
