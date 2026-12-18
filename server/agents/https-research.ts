import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpsRequest, type RequestOptions } from "node:https";


const MAX_BYTES = 350_000;
const REQUEST_TIMEOUT_MS = 4_000;
const MAX_REDIRECTS = 2;

type PublicAddress = { address: string; family: 4 | 6 };
type PageResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
type PinnedLookup = NonNullable<RequestOptions["lookup"]>;
type PinnedRequester = (url: URL, lookup: PinnedLookup) => Promise<PageResponse>;

function publicIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = octets;
  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function publicIpv6(address: string): boolean {
  const value = address.toLowerCase();
  const first = Number.parseInt(value.split(":")[0] || "0", 16);
  return first >= 0x2000 && first <= 0x3fff &&
    !value.startsWith("2001:db8:") &&
    !value.startsWith("2002:") &&
    !value.startsWith("2001:0000:");
}

function validPublicAddress(address: PublicAddress): boolean {
  return address.family === 4
    ? publicIpv4(address.address)
    : address.family === 6 && publicIpv6(address.address);
}

async function resolvePinnedPublicAddresses(hostname: string): Promise<PublicAddress[]> {
  if (!hostname || hostname.endsWith(".") || isIP(hostname) !== 0 || hostname.startsWith("[")) {
    throw new Error("Research URLs must use a public DNS hostname, not an IP literal.");
  }
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") ||
    lower.endsWith(".internal") || lower.endsWith(".lan") || lower === "metadata.google.internal"
  ) {
    throw new Error("Private and local destinations are blocked.");
  }
  const addresses = await dnsLookup(hostname, { all: true, verbatim: true });
  const normalized = addresses.map(({ address, family }) => ({ address, family: family as 4 | 6 }));
  if (normalized.length === 0 || !normalized.every(validPublicAddress)) {
    throw new Error("Research hostname did not resolve exclusively to public IP addresses.");
  }
  return normalized;
}

export function createPinnedLookup(addresses: readonly PublicAddress[]): PinnedLookup {
  if (addresses.length === 0 || !addresses.every(validPublicAddress)) {
    throw new Error("A public DNS address is required.");
  }
  return (_hostname, options, callback) => {
    const requestedFamily = typeof options === "object" && options ? options.family : 0;
    const selected = addresses.find((item) => !requestedFamily || item.family === requestedFamily);
    if (!selected) {
      (callback as (error: NodeJS.ErrnoException | null, address: string, family: number) => void)(
        new Error("No pinned address matches the requested IP family."), "", 0,
      );
      return;
    }
    if (typeof options === "object" && options && "all" in options && options.all) {
      (callback as (error: NodeJS.ErrnoException | null, addresses: PublicAddress[]) => void)(
        null,
        [...addresses],
      );
      return;
    }
    (callback as (error: NodeJS.ErrnoException | null, address: string, family: number) => void)(
      null,
      selected.address,
      selected.family,
    );
  };
}

const nodeHttpsRequester: PinnedRequester = (url, pinnedLookup) =>
  new Promise((resolve, reject) => {
    const options: RequestOptions = {
      method: "GET",
      headers: {
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
        "Accept-Encoding": "identity",
        "User-Agent": "AxonResearch/1.0 (+https://axon.velmmotions.me)",
      },
      lookup: pinnedLookup,
      timeout: REQUEST_TIMEOUT_MS,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    };
    const request = httpsRequest(url, options, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > MAX_BYTES) {
          request.destroy(new Error("Research page exceeded the 350 KB response limit."));
          return;
        }
        chunks.push(buffer);
      });
      response.on("end", () => {
        resolve({
          status: response.statusCode ?? 0,
          headers: Object.fromEntries(
            Object.entries(response.headers).map(([key, value]) => [key, value]),
          ),
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("Research request timed out.")));
    request.on("error", reject);
    request.end();
  });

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

function assertAllowedUrl(raw: string, allowedHosts: ReadonlySet<string>): URL {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error("Research URL is invalid."); }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("Hosted research accepts credential-free HTTPS URLs only.");
  }
  if (!allowedHosts.has(url.hostname.toLowerCase())) {
    throw new Error("Research host is not approved for this tenant: " + url.hostname);
  }
  return url;
}

export async function fetchApprovedPublicPages(
  urls: string[],
  allowedHostsInput: readonly string[],
  options: {
    resolve?: (hostname: string) => Promise<PublicAddress[]>;
    request?: PinnedRequester;
    now?: () => Date;
  } = {},
): Promise<string> {
  if (urls.length < 1 || urls.length > 3) throw new Error("Fetch between one and three public pages.");
  const allowedHosts = new Set(allowedHostsInput.map((host) => host.toLowerCase()));
  if (allowedHosts.size === 0) throw new Error("No public research hosts are approved for this agent.");
  const resolve = options.resolve ?? resolvePinnedPublicAddresses;
  const request = options.request ?? nodeHttpsRequester;
  const now = options.now ?? (() => new Date());
  const sections: string[] = [];

  for (const original of [...new Set(urls)]) {
    let url = assertAllowedUrl(original, allowedHosts);
    let response: PageResponse | undefined;
    for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
      const addresses = await resolve(url.hostname);
      if (addresses.length === 0 || !addresses.every(validPublicAddress)) {
        throw new Error("Research destination is not a verified public network address.");
      }
      response = await request(url, createPinnedLookup(addresses));
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const locationHeader = response.headers.location;
        const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
        if (!location) throw new Error("Research redirect did not include a destination.");
        if (redirect === MAX_REDIRECTS) throw new Error("Research page exceeded the redirect limit.");
        url = assertAllowedUrl(new URL(location, url).href, allowedHosts);
        continue;
      }
      break;
    }
    if (!response || response.status < 200 || response.status >= 300) {
      throw new Error("Research page returned HTTP " + (response?.status ?? 0) + ".");
    }
    const rawType = response.headers["content-type"];
    const contentType = Array.isArray(rawType) ? rawType[0] : rawType;
    if (!contentType || !/^(text\/html|application\/xhtml\+xml|text\/plain)(;|$)/i.test(contentType)) {
      throw new Error("Research page did not return HTML or plain text.");
    }
    const extracted = contentType.toLowerCase().startsWith("text/plain")
      ? { title: "", text: response.body.slice(0, 6_500) }
      : htmlToText(response.body);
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
