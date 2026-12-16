import assert from "node:assert/strict";
import test from "node:test";
import { createServer as createNetServer, connect as netConnect } from "node:net";
import { assertApprovedPublicBrowserUrl } from "./browser-actions.ts";
import { parsePinnedConnectAuthority, resolvePinnedPublicAddress, startPinnedEgressProxy } from "./pinned-egress-proxy.ts";

const publicHost = async () => true;

test("browser URL validation allows only an explicitly approved exact hostname", async () => {
  assert.equal(
    await assertApprovedPublicBrowserUrl(
      "https://docs.example.com/guide",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    "https://docs.example.com/guide",
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl("https://sub.docs.example.com/guide", ["docs.example.com"], ["/guide"], publicHost),
    /not approved/,
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl("https://docs.example.com.attacker.test/guide", ["docs.example.com"], ["/guide"], publicHost),
    /not approved/,
  );
});

test("browser URL validation rejects local destinations, credentials and non-HTTP schemes", async () => {
  for (const url of [
    "http://127.0.0.1:8080/",
    "http://localhost/",
    "http://192.168.1.2/",
    "file:///etc/passwd",
    "https://user:password@docs.example.com/",
  ]) {
    await assert.rejects(
      assertApprovedPublicBrowserUrl(url, ["docs.example.com", "127.0.0.1", "localhost"], ["/"], publicHost),
    );
  }
});

test("browser URL validation rejects non-standard ports and wildcard host grants", async () => {
  await assert.rejects(
    assertApprovedPublicBrowserUrl("https://docs.example.com:8443/guide", ["docs.example.com"], ["/guide"], publicHost),
    /standard ports/,
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl("https://docs.example.com/guide", ["*.example.com"], ["/guide"], publicHost),
    /not approved/,
  );
});

test("browser URL validation requires a public DNS result, not just a matching hostname", async () => {
  await assert.rejects(
    assertApprovedPublicBrowserUrl(
      "https://docs.example.com/",
      ["docs.example.com"],
      ["/"],
      async () => false,
    ),
    /public IP addresses/,
  );
});


test("browser URL validation also requires explicit path-prefix approval", async () => {
  assert.equal(
    await assertApprovedPublicBrowserUrl(
      "https://docs.example.com/guide/start",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    "https://docs.example.com/guide/start",
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl(
      "https://docs.example.com/admin",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    /path is not approved/,
  );
  await assert.rejects(
    assertApprovedPublicBrowserUrl(
      "https://docs.example.com/guide-old",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    /path is not approved/,
  );
});

test("browser URL validation rejects encoded path traversal", async () => {
  await assert.rejects(
    assertApprovedPublicBrowserUrl(
      "https://docs.example.com/guide%2f..%2fadmin",
      ["docs.example.com"],
      ["/guide"],
      publicHost,
    ),
    /traversal/,
  );
});


test("pinned egress accepts only exact approved host CONNECT requests on HTTPS port 443", () => {
  assert.equal(parsePinnedConnectAuthority("docs.example.com:443", ["docs.example.com"]), "docs.example.com");
  assert.equal(parsePinnedConnectAuthority("DOCS.EXAMPLE.COM.:443", ["docs.example.com"]), "docs.example.com");
  for (const authority of [
    "docs.example.com:80",
    "sub.docs.example.com:443",
    "docs.example.com.attacker.test:443",
    "127.0.0.1:443",
    "localhost:443",
    "docs.example.com:443@attacker.test",
    "[2606:4700:4700::1111]:443",
    "docs.example.com",
  ]) {
    assert.throws(() => parsePinnedConnectAuthority(authority, ["docs.example.com"]));
  }
});

test("pinned egress resolves a host once and returns the exact validated IP to connect", async () => {
  const resolved = await resolvePinnedPublicAddress("docs.example.com", async (hostname) => {
    assert.equal(hostname, "docs.example.com");
    return [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ];
  });
  assert.deepEqual(resolved, { address: "93.184.216.34", family: 4 });
});

test("pinned egress rejects the entire DNS answer set if any answer is not public", async () => {
  await assert.rejects(
    resolvePinnedPublicAddress("docs.example.com", async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.8", family: 4 },
    ]),
    /non-public address set/,
  );
  await assert.rejects(
    resolvePinnedPublicAddress("docs.example.com", async () => [
      { address: "2606:4700:4700::1111", family: 6 },
      { address: "3fff::1", family: 6 },
    ]),
    /non-public address set/,
  );
  await assert.rejects(
    resolvePinnedPublicAddress("docs.example.com", async () => []),
    /empty or non-public address set/,
  );
});

test("pinned egress rejects malformed hostnames and IP literals before DNS lookup", async () => {
  let lookupCalls = 0;
  const resolver = async () => {
    lookupCalls += 1;
    return [{ address: "93.184.216.34", family: 4 }];
  };
  for (const hostname of ["127.0.0.1", "localhost", "*.example.com", "bad..example.com"]) {
    await assert.rejects(resolvePinnedPublicAddress(hostname, resolver));
  }
  assert.equal(lookupCalls, 0);
});


function readSocketUntil(socket: import("node:net").Socket, marker: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    const cleanup = () => {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const onData = (chunk: Buffer) => {
      data += chunk.toString("utf8");
      if (data.includes(marker)) {
        cleanup();
        resolve(data);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Proxy socket closed before the expected response arrived."));
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

test("pinned egress proxy challenges for credentials and connects to the validated IP", async (t) => {
  const upstream = createNetServer((socket) => {
    socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
  });
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(0, "127.0.0.1", resolve);
  });
  const upstreamAddress = upstream.address();
  assert.ok(upstreamAddress && typeof upstreamAddress !== "string");
  let connectedTarget: { address: string; family: number } | undefined;
  const proxy = await startPinnedEgressProxy({
    allowedHosts: ["docs.example.com"],
    resolver: async () => [{ address: "93.184.216.34", family: 4 }],
    connector: (target) => {
      connectedTarget = target;
      return netConnect({ host: "127.0.0.1", port: upstreamAddress.port });
    },
  });
  const proxyAddress = new URL(proxy.proxy.server);
  const proxyPort = Number(proxyAddress.port);
  let unauthenticated: import("node:net").Socket | undefined;
  let authenticated: import("node:net").Socket | undefined;
  t.after(async () => {
    unauthenticated?.destroy();
    authenticated?.destroy();
    await proxy.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  unauthenticated = netConnect({ host: "127.0.0.1", port: proxyPort });
  await new Promise<void>((resolve, reject) => {
    unauthenticated!.once("connect", resolve);
    unauthenticated!.once("error", reject);
  });
  const challengePromise = readSocketUntil(unauthenticated, "Proxy-Authenticate: Basic");
  unauthenticated.write("CONNECT docs.example.com:443 HTTP/1.1\\r\\nHost: docs.example.com:443\\r\\n\\r\\n");
  const challenge = await challengePromise;
  assert.match(challenge, /407 Proxy Authentication Required/);
  assert.equal(connectedTarget, undefined);
  unauthenticated.destroy();

  authenticated = netConnect({ host: "127.0.0.1", port: proxyPort });
  await new Promise<void>((resolve, reject) => {
    authenticated!.once("connect", resolve);
    authenticated!.once("error", reject);
  });
  const authorization = Buffer.from(`${proxy.proxy.username}:${proxy.proxy.password}`).toString("base64");
  const tunnelPromise = readSocketUntil(authenticated, "200 Connection Established");
  authenticated.write(
    `CONNECT docs.example.com:443 HTTP/1.1\\r\\nHost: docs.example.com:443\\r\\nProxy-Authorization: Basic ${authorization}\\r\\n\\r\\n`,
  );
  const tunnel = await tunnelPromise;
  assert.match(tunnel, /200 Connection Established/);
  assert.deepEqual(connectedTarget, { address: "93.184.216.34", family: 4 });

  const echoPromise = readSocketUntil(authenticated, "echo:ping");
  authenticated.write("ping");
  assert.match(await echoPromise, /echo:ping/);
});
