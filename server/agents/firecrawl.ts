import { isPublicResearchUrl } from "./browser-research.ts";

export type FirecrawlEnvironment = { FIRECRAWL_ENABLED?: string; FIRECRAWL_API_KEY?: string };
export type FirecrawlOptions = {
  allowedHosts: string[];
  env?: FirecrawlEnvironment;
  fetcher?: typeof fetch;
  publicUrlCheck?: (url: string) => Promise<boolean>;
  timeoutMs?: number;
};

export function isFirecrawlEnabled(env: FirecrawlEnvironment = process.env): boolean {
  return env.FIRECRAWL_ENABLED === "true" && Boolean(env.FIRECRAWL_API_KEY?.trim());
}

export async function scrapeWithFirecrawl(rawUrl: string, options: FirecrawlOptions): Promise<{
  requestedUrl: string; finalUrl: string; title: string; markdown: string;
}> {
  const env = options.env ?? process.env;
  if (env.FIRECRAWL_ENABLED !== "true") throw new Error("Firecrawl is disabled. Set FIRECRAWL_ENABLED=true and configure the API key to enable it.");
  const apiKey = env.FIRECRAWL_API_KEY?.trim();
  if (!apiKey) throw new Error("Firecrawl is disabled because FIRECRAWL_API_KEY is not configured.");

  let target: URL;
  try { target = new URL(rawUrl); } catch { throw new Error("Firecrawl requires a valid public HTTPS URL."); }
  if (target.protocol !== "https:" || target.username || target.password || (target.port && target.port !== "443")) {
    throw new Error("Firecrawl accepts only credential-free HTTPS URLs on the standard port.");
  }
  const allowedHosts = new Set(options.allowedHosts.map((host) => host.toLowerCase()));
  if (!allowedHosts.has(target.hostname.toLowerCase())) {
    throw new Error("Firecrawl host is not approved by tenant policy: " + target.hostname);
  }
  const publicUrlCheck = options.publicUrlCheck ?? isPublicResearchUrl;
  if (!(await publicUrlCheck(target.href))) throw new Error("Firecrawl refused a private, reserved, or unresolved destination.");

  const fetcher = options.fetcher ?? fetch;
  const response = await fetcher("https://api.firecrawl.dev/v2/scrape", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ url: target.href, formats: ["markdown"], onlyMainContent: true, timeout: 10_000 }),
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  const responseText = await response.text();
  if (responseText.length > 1_000_000) throw new Error("Firecrawl response exceeded the 1 MB response limit.");
  if (!response.ok) throw new Error("Firecrawl returned HTTP " + response.status + ".");
  let payload: {
    success?: boolean; data?: { markdown?: string; content?: string; metadata?: { title?: string; sourceURL?: string; url?: string } };
  };
  try { payload = JSON.parse(responseText) as typeof payload; }
  catch { throw new Error("Firecrawl returned an invalid JSON response."); }
  if (payload.success === false || !payload.data) throw new Error("Firecrawl did not return a successful page extraction.");

  const finalUrl = payload.data.metadata?.sourceURL ?? payload.data.metadata?.url ?? target.href;
  let finalTarget: URL;
  try { finalTarget = new URL(finalUrl); } catch { throw new Error("Firecrawl returned an invalid final URL."); }
  if (finalTarget.protocol !== "https:" || !allowedHosts.has(finalTarget.hostname.toLowerCase())) {
    throw new Error("Firecrawl redirect destination is not approved by tenant policy.");
  }
  if (!(await publicUrlCheck(finalTarget.href))) throw new Error("Firecrawl final destination is not a verified public address.");
  const markdown = String(payload.data.markdown ?? payload.data.content ?? "").slice(0, 8_000).trim();
  if (!markdown) throw new Error("Firecrawl returned no Markdown content.");
  return { requestedUrl: target.href, finalUrl: finalTarget.href, title: String(payload.data.metadata?.title ?? "").slice(0, 300), markdown };
}
