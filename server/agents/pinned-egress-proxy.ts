import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, type IncomingMessage } from "node:http";
import { connect as netConnect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";

type ResolvedAddress = { address: string; family: number };
type AddressResolver = (hostname: string) => Promise<ResolvedAddress[]>;
type UpstreamConnector = (target: ResolvedAddress) => Socket;

const MAX_TUNNELS = 8;
const SOCKET_IDLE_TIMEOUT_MS = 60_000;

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

function isPublicAddress(address: string, family: number): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) return isPublicIpv4(address);
  if (family !== 6) return false;

  const parts = address.toLowerCase().split(":");
  const first = Number.parseInt(parts[0] || "0", 16);
  const second = Number.parseInt(parts[1] || "0", 16);
  // Global unicast only; exclude documentation, special-purpose, 6to4 and
  // IPv4-mapped/compatible ranges rather than treating all IPv6 as public.
  return first >= 0x2000 && first <= 0x3fff &&
    !(first === 0x2001 && (second <= 0x01ff || second === 0x0db8)) &&
    first !== 0x2002 &&
    first !== 0x3fff;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

function isAllowedDnsHostname(hostname: string): boolean {
  const host = normalizeHost(hostname);
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    return false;
  }
  return !["localhost", "local", "internal", "lan", "test", "invalid"].some(
    (suffix) => host === suffix || host.endsWith("." + suffix),
  );
}

function defaultResolve(hostname: string): Promise<ResolvedAddress[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

function defaultConnect(target: ResolvedAddress): Socket {
  // Connecting to the resolved IP literal prevents a second DNS lookup by Node.
  return netConnect({ host: target.address, port: 443, family: target.family });
}

/** Resolve once, reject the entire answer set if any address is not public, then pin one address. */
export async function resolvePinnedPublicAddress(
  hostname: string,
  resolver: AddressResolver = defaultResolve,
): Promise<ResolvedAddress> {
  const normalized = normalizeHost(hostname);
  if (
    !isAllowedDnsHostname(normalized) ||
    normalized.length > 253 ||
    isIP(normalized) !== 0
  ) {
    throw new Error("Pinned egress requires a valid public DNS hostname, not an IP literal.");
  }

  const addresses = await resolver(normalized);
  if (
    addresses.length === 0 ||
    addresses.some(({ address, family }) => !isPublicAddress(address, family))
  ) {
    throw new Error("Pinned egress DNS returned an empty or non-public address set.");
  }

  return addresses[0];
}

/** Parse only an exact approved DNS name on HTTPS's standard port. */
export function parsePinnedConnectAuthority(authority: string, allowedHosts: string[]): string {
  if (!/^[a-z0-9.-]+:443$/i.test(authority)) {
    throw new Error("Pinned egress accepts CONNECT to an approved DNS hostname on port 443 only.");
  }
  const hostname = normalizeHost(authority.slice(0, -4));
  if (
    !isAllowedDnsHostname(hostname) ||
    hostname.length > 253 ||
    isIP(hostname) !== 0
  ) {
    throw new Error("Pinned egress CONNECT authority is invalid.");
  }
  const approved = new Set(allowedHosts.map(normalizeHost).filter(Boolean));
  if (!approved.has(hostname)) {
    throw new Error("Pinned egress hostname is not approved by tenant policy.");
  }
  return hostname;
}

function writeProxyError(socket: Duplex, status: number, reason: string): void {
  if (!socket.destroyed) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
}

function writeProxyAuthenticationRequired(socket: Duplex): void {
  if (!socket.destroyed) {
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Axon pinned egress"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  }
}

function hasProxyCredentials(request: IncomingMessage, expected: string): boolean {
  const value = request.headers["proxy-authorization"];
  if (typeof value !== "string") return false;
  const received = Buffer.from(value);
  const wanted = Buffer.from(expected);
  return received.length === wanted.length && timingSafeEqual(received, wanted);
}

export type PinnedEgressProxy = {
  proxy: { server: string; username: string; password: string };
  close: () => Promise<void>;
};

export async function startPinnedEgressProxy(options: {
  allowedHosts: string[];
  resolver?: AddressResolver;
  connector?: UpstreamConnector;
}): Promise<PinnedEgressProxy> {
  const allowedHosts = options.allowedHosts.map(normalizeHost).filter(Boolean);
  if (allowedHosts.length === 0) throw new Error("Pinned egress requires at least one approved hostname.");

  const resolver = options.resolver ?? defaultResolve;
  const connector = options.connector ?? defaultConnect;
  const username = "axon";
  const password = randomBytes(32).toString("hex");
  const expectedAuthorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const sockets = new Set<Duplex>();
  const clients = new Set<Duplex>();

  const server = createServer((_request, response) => {
    response.writeHead(405, { connection: "close", "content-length": "0" });
    response.end();
  });

  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });

  server.on("connect", (request, clientSocket, head) => {
    if (clients.size >= MAX_TUNNELS) {
      writeProxyError(clientSocket, 503, "Proxy Capacity Reached");
      return;
    }
    clients.add(clientSocket);
    sockets.add(clientSocket);
    clientSocket.once("close", () => {
      clients.delete(clientSocket);
      sockets.delete(clientSocket);
    });

    if (!hasProxyCredentials(request, expectedAuthorization)) {
      writeProxyAuthenticationRequired(clientSocket);
      return;
    }

    let hostname: string;
    try {
      hostname = parsePinnedConnectAuthority(request.url ?? "", allowedHosts);
    } catch {
      writeProxyError(clientSocket, 403, "Destination Not Approved");
      return;
    }

    void (async () => {
      let upstream: Socket | undefined;
      try {
        const target = await resolvePinnedPublicAddress(hostname, resolver);
        if (clientSocket.destroyed) return;

        upstream = connector(target);
        sockets.add(upstream);
        upstream.once("close", () => sockets.delete(upstream!));
        upstream.setTimeout(SOCKET_IDLE_TIMEOUT_MS, () => upstream?.destroy());

        let established = false;
        upstream.once("connect", () => {
          if (clientSocket.destroyed) {
            upstream?.destroy();
            return;
          }
          established = true;
          clientSocket.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: Axon-Pinned-Egress\r\n\r\n");
          if (head.length > 0) upstream?.write(head);
          clientSocket.pipe(upstream!);
          upstream!.pipe(clientSocket);
        });
        upstream.once("error", () => {
          if (!established) writeProxyError(clientSocket, 502, "Pinned Upstream Unavailable");
          else clientSocket.destroy();
        });
        clientSocket.once("error", () => upstream?.destroy());
        clientSocket.once("close", () => upstream?.destroy());
      } catch {
        upstream?.destroy();
        writeProxyError(clientSocket, 502, "Pinned Destination Unavailable");
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Pinned egress proxy failed to bind to a loopback TCP port.");
  }

  return {
    proxy: {
      server: `http://127.0.0.1:${address.port}`,
      username,
      password,
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    },
  };
}
