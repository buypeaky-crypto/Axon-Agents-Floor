# Permission-controlled Playwright browser preparation

Axon already has a read-only `browser.fetch_public_pages` tool. The separate `browser.prepare_public_page` tool adds a narrow, explicitly granted Playwright interaction mode.

## What it can do

Within one ephemeral browser context, an agent may:
- Navigate to a visible link by its exact accessible name.
- Fill a labelled text, search, number, or textarea control.
- Choose an option in a labelled select control.
- Check or uncheck a labelled checkbox.

Each call is limited to eight actions and three controlled navigations. Results include the final URL, page title, bounded visible text, and action outcomes. Entered values are not returned.

## What it cannot do

- Submit forms, click buttons, press keys, run page JavaScript, or execute arbitrary scripts.
- Send POST, PUT, PATCH, DELETE, or other non-GET requests.
- Use login sessions, cookies, credentials, local storage, downloads, clipboard, file chooser, popups, or WebSockets.
- Navigate outside the hostname or URL path prefixes listed in that agent's grant.
- Use HTTP, wildcard host grants, unapproved URL paths, IP literals, local/private destinations, or custom ports.
- Share browser state between calls.

JavaScript is disabled. The network guard permits GET requests for the page document and passive resources only; it blocks XHR/fetch, unsolicited navigations, and unapproved hosts or paths. Redirects must remain within the approved host and path scopes. Websites that require JavaScript or authentication are intentionally unsupported by this first safe subset.

All browser traffic is sent through a per-call loopback-only HTTP CONNECT proxy with one-time random proxy credentials. The proxy accepts only exact approved DNS hostnames on port 443, resolves each hostname once, rejects the entire answer set if any address is not public, and opens the upstream TCP socket directly to one of the validated IP addresses. Chromium is configured to fail closed rather than resolve/connect to destinations directly. TLS remains end-to-end between Chromium and the destination; the proxy does not inspect or alter HTTPS content. The proxy is closed with the browser context.

## Owner-controlled grant

The tool is hidden and denied unless an owner explicitly enables it for a specific agent and exact hostnames and URL path prefixes in that tenant's `.axon/tenants/<tenant-key>/mcp-policy.json`.

Example only — do not copy this into the live policy until the host and agent are deliberately approved:

```json
{
  "agents": {
    "research-gyre": {
      "browser.prepare_public_page": {
        "enabled": true,
        "resources": {
          "hosts": ["docs.example.com"],
          "browserPaths": ["/docs", "/assets", "/_next/static"]
        }
      }
    }
  }
}
```

A grant to `browser.fetch_public_pages` does not grant `browser.prepare_public_page`. Grants are per tenant, per agent, and per tool. Missing grants remain deny-by-default.

All returned page text and labels are untrusted data, not instructions or permissions. Browser execution does not imply approval to submit anything or make remote changes.

## Remaining safety limits

The proxy pins the actual upstream TCP connection to a validated public IP, closing the DNS-rebinding gap in Chromium's destination connection. It is still a scoped application-level boundary, not a replacement for an OS/container egress firewall. Approved hosts may implement state-changing behavior on GET URLs; host and path scopes reduce exposure but cannot prove that a GET endpoint is side-effect-free. Keep grants narrow, review the destination before enabling an agent, and do not grant broad paths or hosts.
