import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { chromium } from "playwright";

export interface PublicPageExtract {
  requestedUrl: string;
  finalUrl?: string;
  title?: string;
  retrievedAt: string;
  text?: string;
  error?: string;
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

function formatExtracts(pages: PublicPageExtract[]): string {
  if (pages.length === 0) return "";
  return pages.map((page, index) => [
    `SOURCE ${index + 1}`,
    `Requested URL: ${page.requestedUrl}`,
    page.finalUrl ? `Final URL: ${page.finalUrl}` : "",
    page.title ? `Title: ${page.title}` : "",
    `Retrieved at: ${page.retrievedAt}`,
    page.error ? `Extraction error: ${page.error}` : "",
    page.text ? `Page text (truncated):\n${page.text}` : "",
  ].filter(Boolean).join("\n")).join("\n\n---\n\n");
}

export async function collectPublicPageContext(input: string): Promise<string> {
  const urls = extractResearchUrls(input);
  if (urls.length === 0) return "";

  const pages: PublicPageExtract[] = [];
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      args: ["--disable-dev-shm-usage", "--no-sandbox"],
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
        const page = await context.newPage();
        await page.route("**/*", async (route) => {
          const target = route.request().url();
          if (target === "about:blank") return route.continue();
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
        pages.push({
          requestedUrl,
          finalUrl,
          title: data.title.slice(0, 300),
          retrievedAt,
          text: data.text.replace(/\n{3,}/g, "\n\n").slice(0, MAX_TEXT_PER_PAGE),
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
