import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isIP } from "node:net";
import { chromium } from "playwright";

export interface PublicPageExtract {
  requestedUrl: string;
  finalUrl?: string;
  title?: string;
  retrievedAt: string;
  text?: string;
  error?: string;
  changeStatus?: "first-observation" | "unchanged" | "changed";
  previousObservedAt?: string;
  previousText?: string;
}

const MAX_PAGES = 3;
const MAX_TEXT_PER_PAGE = 6500;
const NAVIGATION_TIMEOUT_MS = 25_000;

export function extractResearchUrls(input: string): string[] {
  const raw = input.match(/https?:\/\/[^\s<>"']+/gi) ?? [];
  const urls = raw
    .map((value) => value.replace(/[),.;\]}]+$/g, ""))
    .filter(Boolean);
  return [...new Set(urls)].slice(0, MAX_PAGES);
}

function isPublicIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b, c] = octets;
  if (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  ) return false;
  return true;
}

function isPublicIpv6(address: string): boolean {
  const value = address.toLowerCase();
  // Require global-unicast 2000::/3; this excludes loopback, link-local,
  // unique-local, multicast, IPv4-mapped, and unspecified addresses.
  const firstSegment = Number.parseInt(value.split(":")[0] || "0", 16);
  return firstSegment >= 0x2000 && firstSegment <= 0x3fff && !value.startsWith("2001:db8:");
}

export function isAllowedResearchMethod(method: string): boolean {
  // Research extraction is a GET-only operation. Block form submissions,
  // writes, preflights and other non-GET requests from untrusted pages.
  return method.trim().toUpperCase() === "GET";
}

export function isObviouslyUnsafeResearchUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol)) return true;
    if (url.username || url.password) return true;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    if (
      !hostname ||
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".lan") ||
      hostname === "metadata.google.internal"
    ) return true;
    const ipHostname = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    const version = isIP(ipHostname);
    // IP literals are denied. Research URLs should use a public DNS name.
    if (version !== 0) return true;
    return false;
  } catch {
    return true;
  }
}

export async function isPublicResearchUrl(raw: string): Promise<boolean> {
  if (isObviouslyUnsafeResearchUrl(raw)) return false;
  try {
    const hostname = new URL(raw).hostname;
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    if (addresses.length === 0) return false;
    return addresses.every(({ address, family }) =>
      family === 4 ? isPublicIpv4(address) : family === 6 ? isPublicIpv6(address) : false,
    );
  } catch {
    return false;
  }
}


type SourceObservation = {
  observedAt: string;
  lastSeenAt: string;
  contentHash: string;
  title: string;
  text: string;
  seenCount: number;
};
type SourceHistory = {
  schemaVersion: 1;
  url: string;
  observations: SourceObservation[];
};

export function hashSourceContent(title: string, text: string): string {
  return createHash("sha256").update(title).update("\\n").update(text).digest("hex");
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2), "utf8");
  renameSync(temporary, path);
}

function rememberSource(
  page: {
    requestedUrl: string;
    finalUrl: string;
    title: string;
    text: string;
    retrievedAt: string;
  },
  historyDirectory?: string,
): Pick<PublicPageExtract, "changeStatus" | "previousObservedAt" | "previousText"> {
  const sourceUrl = page.finalUrl || page.requestedUrl;
  const sourceId = createHash("sha256").update(sourceUrl).digest("hex");
  const directory = historyDirectory ?? resolve(process.cwd(), ".axon", "sources");
  mkdirSync(directory, { recursive: true });
  const filePath = join(directory, `${sourceId}.json`);
  let history: SourceHistory = { schemaVersion: 1, url: sourceUrl, observations: [] };

  if (existsSync(filePath)) {
    try {
      const saved = JSON.parse(readFileSync(filePath, "utf8")) as SourceHistory;
      if (saved.schemaVersion === 1 && saved.url === sourceUrl && Array.isArray(saved.observations)) history = saved;
    } catch {
      // Keep the current fetch useful even if an old local history file is corrupt.
    }
  }

  const contentHash = hashSourceContent(page.title, page.text);
  const previous = history.observations.at(-1);
  if (!previous) {
    history.observations.push({
      observedAt: page.retrievedAt, lastSeenAt: page.retrievedAt, contentHash,
      title: page.title, text: page.text, seenCount: 1,
    });
    writeJsonAtomic(filePath, history);
    return { changeStatus: "first-observation" };
  }

  if (previous.contentHash === contentHash) {
    previous.lastSeenAt = page.retrievedAt;
    previous.seenCount += 1;
    writeJsonAtomic(filePath, history);
    return { changeStatus: "unchanged", previousObservedAt: previous.observedAt };
  }

  const previousObservedAt = previous.observedAt;
  const previousText = previous.text.slice(0, 2500);
  history.observations.push({
    observedAt: page.retrievedAt, lastSeenAt: page.retrievedAt, contentHash,
    title: page.title, text: page.text, seenCount: 1,
  });
  writeJsonAtomic(filePath, history);
  return { changeStatus: "changed", previousObservedAt, previousText };
}

function formatExtracts(pages: PublicPageExtract[]): string {
  if (pages.length === 0) return "";
  return pages.map((page, index) => [
    `SOURCE ${index + 1}`,
    `Requested URL: ${page.requestedUrl}`,
    page.finalUrl ? `Final URL: ${page.finalUrl}` : "",
    page.title ? `Title: ${page.title}` : "",
    `Retrieved at: ${page.retrievedAt}`,
    page.changeStatus ? `History status: ${page.changeStatus}` : "",
    page.previousObservedAt ? `Previous observation: ${page.previousObservedAt}` : "",
    page.previousText ? `Previous page excerpt:\\n${page.previousText}` : "",
    page.error ? `Extraction error: ${page.error}` : "",
    page.text ? `Page text (truncated):\n${page.text}` : "",
  ].filter(Boolean).join("\n")).join("\n\n---\n\n");
}

export async function collectPublicPageContext(
  input: string,
  options: { historyDirectory?: string } = {},
): Promise<string> {
  const urls = extractResearchUrls(input);
  if (urls.length === 0) return "";

  const pages: PublicPageExtract[] = [];
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage"],
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [
      "Browser extraction was unavailable on this machine.",
      "No pages were fetched. Do not pretend research was performed.",
      `Browser launch error: ${message.slice(0, 500)}`,
    ].join("\n");
  }

  try {
    for (const requestedUrl of urls) {
      const retrievedAt = new Date().toISOString();
      if (!(await isPublicResearchUrl(requestedUrl))) {
        pages.push({ requestedUrl, retrievedAt, error: "Blocked: URL is not a verified public HTTP(S) destination." });
        continue;
      }

      const context = await browser.newContext({
        javaScriptEnabled: true,
        serviceWorkers: "block",
        acceptDownloads: false,
        ignoreHTTPSErrors: false,
      });
      try {
        // Do not allow page scripts to open arbitrary WebSocket connections.
        await context.routeWebSocket("**/*", async (socket) => {
          await socket.close({ code: 1008, reason: "WebSocket access is disabled for Axon research" });
        });

        const page = await context.newPage();
        await page.route("**/*", async (route) => {
          const request = route.request();
          const target = request.url();
          if (target === "about:blank") return route.continue();
          if (!isAllowedResearchMethod(request.method())) return route.abort("blockedbyclient");
          if (await isPublicResearchUrl(target)) return route.continue();
          return route.abort("blockedbyclient");
        });

        const response = await page.goto(requestedUrl, {
          waitUntil: "domcontentloaded",
          timeout: NAVIGATION_TIMEOUT_MS,
        });
        if (!response) throw new Error("Navigation returned no HTTP response.");
        const finalUrl = page.url();
        if (!(await isPublicResearchUrl(finalUrl))) {
          throw new Error("Final redirect destination was blocked.");
        }
        await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => undefined);
        const data = await page.evaluate(() => ({
          title: document.title || "",
          text: document.body?.innerText || "",
        }));
        const title = data.title.slice(0, 300);
        const text = data.text.replace(/\\n{3,}/g, "\\n\\n").slice(0, MAX_TEXT_PER_PAGE);
        const history = rememberSource({ requestedUrl, finalUrl, title, text, retrievedAt }, options.historyDirectory);
        pages.push({
          requestedUrl,
          finalUrl,
          title,
          retrievedAt,
          text,
          ...history,
        });
      } catch (error) {
        pages.push({
          requestedUrl,
          retrievedAt,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        });
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  return formatExtracts(pages);
}
