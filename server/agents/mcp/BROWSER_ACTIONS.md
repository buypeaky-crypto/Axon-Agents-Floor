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
- Use wildcard host grants, unapproved URL paths, IP literals, local/private destinations, or custom ports.
- Share browser state between calls.

JavaScript is disabled. The network guard permits GET requests for the page document and passive resources only; it blocks XHR/fetch, unsolicited navigations, and unapproved hosts. HTTP redirects must remain within the approved host set. Websites that require JavaScript or authentication are intentionally unsupported by this first safe subset.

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

## Residual network boundary

The public-address DNS check runs before navigation and for each permitted request, but it does not pin Chromium's socket connection to the exact IP address returned by that check. Treat this as a tightly scoped local-owner feature, not a hardened internet egress boundary. Do not grant it to untrusted agents or broad host/path scopes until an IP-pinning egress proxy is added and tested. Approved hosts may also implement state-changing behavior on GET URLs; path prefixes reduce exposure but do not prove that a GET endpoint is side-effect-free.
