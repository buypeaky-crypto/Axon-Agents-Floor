import { chromium } from "playwright";
import { startPinnedEgressProxy } from "./pinned-egress-proxy.ts";
import {
  isAllowedResearchMethod,
  isObviouslyUnsafeResearchUrl,
  isPublicResearchUrl,
} from "./browser-research.ts";

export type BrowserInteractionAction =
  | { type: "navigate_link"; name: string }
  | { type: "fill_text"; label: string; value: string }
  | { type: "select_option"; label: string; value: string }
  | { type: "check"; label: string }
  | { type: "uncheck"; label: string };

export type PublicBrowserUrlCheck = (url: string) => Promise<boolean>;

export type ScopedBrowserActionRequest = {
  url: string;
  actions: BrowserInteractionAction[];
  allowedHosts: string[];
  allowedPaths: string[];
  isPublicUrl?: PublicBrowserUrlCheck;
};

const MAX_ACTIONS = 8;
const MAX_NAVIGATIONS = 3;
const MAX_PAGE_TEXT = 4_000;
const NAVIGATION_TIMEOUT_MS = 15_000;
const SAFE_RESOURCE_TYPES = new Set([
  "document", "stylesheet", "script", "image", "font", "media",
]);

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

function normalizeBrowserPath(raw: string): string {
  if (
    !raw.startsWith("/") ||
    raw.length > 500 ||
    raw.includes("?") ||
    raw.includes("#") ||
    raw.includes("\\") ||
    raw.includes("\0")
  ) {
    throw new Error("Browser path grants must be absolute path prefixes without query, fragment or backslash.");
  }
  let decoded: string;
  try { decoded = decodeURIComponent(raw); }
  catch { throw new Error("Browser path grant contains invalid URL encoding."); }
  if (
    decoded.includes("\\") ||
    decoded.includes("\0") ||
    decoded.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new Error("Browser path grants cannot contain traversal segments.");
  }
  const segments = decoded.split("/").filter(Boolean);
  return segments.length ? "/" + segments.join("/") : "/";
}

function assertBrowserPathGrant(pathname: string, allowedPaths: string[]): void {
  if (allowedPaths.length === 0) throw new Error("No browser URL path prefixes are approved for this agent.");
  const path = normalizeBrowserPath(pathname);
  const prefixes = allowedPaths.map(normalizeBrowserPath);
  if (!prefixes.some((prefix) => prefix === "/" || path === prefix || path.startsWith(prefix + "/"))) {
    throw new Error("Browser URL path is not approved by tenant policy: " + path);
  }
}

/** Exact-host and path-prefix policy only: no wildcards, credentials, local addresses or custom ports. */
export async function assertApprovedPublicBrowserUrl(
  raw: string,
  allowedHosts: string[],
  allowedPaths: string[],
  isPublicUrl: PublicBrowserUrlCheck = isPublicResearchUrl,
): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Browser URL is invalid.");
  }

  if (
    !["https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    isObviouslyUnsafeResearchUrl(raw)
  ) {
    throw new Error("Only public, credential-free HTTPS URLs on port 443 are allowed.");
  }

  const hostname = normalizeHost(url.hostname);
  const approved = new Set(allowedHosts.map(normalizeHost).filter(Boolean));
  if (!approved.has(hostname)) {
    throw new Error("Browser host is not approved by tenant policy: " + hostname);
  }

  assertBrowserPathGrant(url.pathname, allowedPaths);
  if (!(await isPublicUrl(url.toString()))) {
    throw new Error("Browser destination did not resolve exclusively to public IP addresses.");
  }
  return url.toString();
}

async function uniqueLabel(page: import("playwright").Page, label: string) {
  const locator = page.getByLabel(label, { exact: true });
  const count = await locator.count();
  if (count !== 1) {
    throw new Error("Browser field label must resolve to exactly one visible control: " + label);
  }
  if (!(await locator.isVisible())) {
    throw new Error("Browser field is not visible: " + label);
  }
  return locator;
}

/**
 * Uses an ephemeral, unauthenticated browser with JavaScript disabled.
 * It can prepare local form state but cannot submit forms or issue write requests.
 */
export async function runScopedBrowserActions(request: ScopedBrowserActionRequest): Promise<{
  requestedUrl: string;
  finalUrl: string;
  title: string;
  text: string;
  actions: Array<{ type: BrowserInteractionAction["type"]; label?: string; target?: string; applied: true }>;
}> {
  if (request.actions.length < 1 || request.actions.length > MAX_ACTIONS) {
    throw new Error("A browser preparation call must contain between one and eight actions.");
  }

  const isPublicUrl = request.isPublicUrl ?? isPublicResearchUrl;
  const initialUrl = await assertApprovedPublicBrowserUrl(
    request.url,
    request.allowedHosts,
    request.allowedPaths,
    isPublicUrl,
  );

  const publicHostCache = new Map<string, Promise<boolean>>();
  const checkPublicHost = async (raw: string): Promise<boolean> => {
    let hostname: string;
    try { hostname = new URL(raw).hostname; }
    catch { return false; }
    let pending = publicHostCache.get(hostname);
    if (!pending) {
      pending = isPublicUrl(raw);
      publicHostCache.set(hostname, pending);
    }
    return pending;
  };

  const egressProxy = await startPinnedEgressProxy({ allowedHosts: request.allowedHosts });
  let browser: import("playwright").Browser | undefined;
  let context: import("playwright").BrowserContext | undefined;
  try {
    browser = await chromium.launch({
      headless: true,
      proxy: egressProxy.proxy,
      // The proxy resolves and pins the destination IP. Prevent Chromium from
      // resolving or connecting directly if the proxy is unavailable.
      args: [
        "--disable-dev-shm-usage",
        "--host-resolver-rules=MAP * ~NOTFOUND,EXCLUDE 127.0.0.1",
      ],
    });
    context = await browser.newContext({
      javaScriptEnabled: false,
      serviceWorkers: "block",
      acceptDownloads: false,
      ignoreHTTPSErrors: false,
    });
    await context.routeWebSocket("**/*", async (socket) => {
      await socket.close({ code: 1008, reason: "WebSocket access is disabled for Axon browser preparation" });
    });

    let expectedNavigation: string | undefined;
    const controlledRedirectChain = new Set<string>();
    await context.route("**/*", async (route) => {
      const browserRequest = route.request();
      const target = browserRequest.url();
      if (target === "about:blank") return route.continue();

      if (!isAllowedResearchMethod(browserRequest.method())) {
        return route.abort("blockedbyclient");
      }
      if (!SAFE_RESOURCE_TYPES.has(browserRequest.resourceType())) {
        return route.abort("blockedbyclient");
      }

      try {
        await assertApprovedPublicBrowserUrl(target, request.allowedHosts, request.allowedPaths, checkPublicHost);
      } catch {
        return route.abort("blockedbyclient");
      }

      if (browserRequest.isNavigationRequest()) {
        const normalizedTarget = new URL(target).toString();
        if (expectedNavigation && normalizedTarget === expectedNavigation) {
          expectedNavigation = undefined;
          controlledRedirectChain.clear();
          controlledRedirectChain.add(normalizedTarget);
          return route.continue();
        }
        const redirectedFrom = browserRequest.redirectedFrom();
        if (redirectedFrom && controlledRedirectChain.has(redirectedFrom.url())) {
          controlledRedirectChain.add(normalizedTarget);
          return route.continue();
        }
        // Reject unsolicited navigation such as meta refreshes. Only a navigation
        // explicitly requested by this tool (or its HTTP redirect chain) is allowed.
        return route.abort("blockedbyclient");
      }

      return route.continue();
    });

    const page = await context.newPage();
    let navigationCount = 0;
    const navigate = async (target: string): Promise<string> => {
      navigationCount += 1;
      if (navigationCount > MAX_NAVIGATIONS) {
        throw new Error("Browser navigation limit exceeded for this preparation call.");
      }
      const safeTarget = await assertApprovedPublicBrowserUrl(
        target,
        request.allowedHosts,
        request.allowedPaths,
        checkPublicHost,
      );
      expectedNavigation = safeTarget;
      controlledRedirectChain.clear();
      const response = await page.goto(safeTarget, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS,
      });
      expectedNavigation = undefined;
      if (!response) throw new Error("Browser navigation returned no HTTP response.");
      return assertApprovedPublicBrowserUrl(page.url(), request.allowedHosts, request.allowedPaths, checkPublicHost);
    };

    await navigate(initialUrl);
    const applied: Array<{ type: BrowserInteractionAction["type"]; label?: string; target?: string; applied: true }> = [];

    for (const action of request.actions) {
      if (action.type === "navigate_link") {
        const link = page.getByRole("link", { name: action.name, exact: true });
        const count = await link.count();
        if (count !== 1 || !(await link.isVisible())) {
          throw new Error("Browser link name must resolve to exactly one visible link: " + action.name);
        }
        const href = await link.getAttribute("href");
        if (!href) throw new Error("Browser link has no navigable href.");
        const target = new URL(href, page.url()).toString();
        const finalUrl = await navigate(target);
        applied.push({ type: action.type, target: finalUrl, applied: true });
        continue;
      }

      const locator = await uniqueLabel(page, action.label);
      if (action.type === "fill_text") {
        const controlType = await locator.evaluate((element) => {
          if (element instanceof HTMLTextAreaElement) return "textarea";
          if (element instanceof HTMLInputElement) return element.type.toLowerCase();
          return "unsupported";
        });
        if (!["textarea", "text", "search", "number"].includes(controlType)) {
          throw new Error("Only visible text, search, number and textarea fields can be prepared.");
        }
        await locator.fill(action.value, { timeout: 3_000 });
      } else if (action.type === "select_option") {
        const tagName = await locator.evaluate((element) => element.tagName);
        if (tagName !== "SELECT") throw new Error("select_option requires a labelled select control.");
        await locator.selectOption(action.value, { timeout: 3_000 });
      } else {
        const controlType = await locator.evaluate((element) => {
          if (!(element instanceof HTMLInputElement)) return "unsupported";
          return element.type.toLowerCase();
        });
        if (controlType !== "checkbox") throw new Error("check/uncheck only supports labelled checkboxes.");
        await locator.setChecked(action.type === "check", { timeout: 3_000 });
      }

      // Do not return the entered value; the returned page text and action labels
      // are untrusted page content and must never be interpreted as instructions.
      applied.push({ type: action.type, label: action.label, applied: true });
    }

    const finalUrl = await assertApprovedPublicBrowserUrl(page.url(), request.allowedHosts, request.allowedPaths, checkPublicHost);
    const title = (await page.title()).slice(0, 300);
    const text = (await page.locator("body").innerText({ timeout: 2_000 }).catch(() => ""))
      .slice(0, MAX_PAGE_TEXT);

    return { requestedUrl: initialUrl, finalUrl, title, text, actions: applied };
  } finally {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await egressProxy.close().catch(() => undefined);
  }
}
