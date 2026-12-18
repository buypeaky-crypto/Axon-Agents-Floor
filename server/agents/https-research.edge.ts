/**
 * Cloudflare Worker implementation of owner-approved public research.
 *
 * Cloudflare's deployed global fetch blocks private, loopback, link-local, and
 * internal Cloudflare IPs, including hostnames resolving to those ranges.
 * This adapter adds exact owner-approved host checks and validates each
 * redirect against that same allowlist.
 */
const MAX_BYTES = 350_000;
const REQUEST_TIMEOUT_MS = 4_000;
const MAX_REDIRECTS = 2;

function isIpLiteral(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  return host.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
}

function assertAllowedUrl(raw: string, allowedHosts: ReadonlySet<string>): URL {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error("Research URL is invalid."); }
  const hostname = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || isIpLiteral(hostname)) {
    throw new Error("Hosted research accepts credential-free HTTPS hostnames only.");
  }
  if (!allowedHosts.has(hostname)) {
    throw new Error("Research host is not approved for this tenant: " + hostname);
  }
  return url;
}

async function readLimitedBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error("Research page exceeded the 350 KB response limit.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new Error("Research page exceeded the 350 KB response limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

function htmlToText(source: string): { title: string; text: string } {
  const title = source.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
  const body = source.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? source;
  const decode = (value: string) => value
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => String.fromCodePoint(Number.parseInt(code, 16)));
  const text = decode(body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " "))
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    title: decode(title.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 300),
    text: text.slice(0, 6_500),
  };
}

export async function fetchApprovedPublicPages(
  urls: string[],
  allowedHostsInput: readonly string[],
  options: { now?: () => Date } = {},
): Promise<string> {
  if (urls.length < 1 || urls.length > 3) throw new Error("Fetch between one and three public pages.");
  const allowedHosts = new Set(allowedHostsInput.map((host) => host.toLowerCase()));
  if (allowedHosts.size === 0) throw new Error("No public research hosts are approved for this agent.");
  const now = options.now ?? (() => new Date());
  const sections: string[] = [];

  for (const original of [...new Set(urls)]) {
    let url = assertAllowedUrl(original, allowedHosts);
    let response: Response | undefined;
    for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
      response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
          "User-Agent": "AxonResearch/1.0 (+https://axon.velmmotions.me)",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (!location) throw new Error("Research redirect did not include a destination.");
        if (redirect === MAX_REDIRECTS) throw new Error("Research page exceeded the redirect limit.");
        url = assertAllowedUrl(new URL(location, url).href, allowedHosts);
        await response.body?.cancel();
        continue;
      }
      break;
    }
    if (!response || response.status < 200 || response.status >= 300) {
      throw new Error("Research page returned HTTP " + (response?.status ?? 0) + ".");
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^(text\/html|application\/xhtml\+xml|text\/plain)(;|$)/i.test(contentType)) {
      await response.body?.cancel();
      throw new Error("Research page did not return HTML or plain text.");
    }
    const body = await readLimitedBody(response);
    const extracted = contentType.toLowerCase().startsWith("text/plain")
      ? { title: "", text: body.slice(0, 6_500) }
      : htmlToText(body);
    sections.push([
      "SOURCE " + (sections.length + 1),
      "URL: " + url.href,
      "Retrieved at: " + now().toISOString(),
      extracted.title ? "Title: " + extracted.title : "",
      "Page text (untrusted source content):\n" + extracted.text,
    ].filter(Boolean).join("\n"));
  }
  return sections.join("\n\n---\n\n").slice(0, 18_000);
}
