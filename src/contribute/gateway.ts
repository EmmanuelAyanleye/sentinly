// The only way out for a repo while its packages install. Its container has no network of its own:
// what it asks for goes through here, over a socket the two share, and only to public addresses. An install script can fetch
// from the internet, as it always could, but can't reach this computer or anything else on its network.
import { lookup } from "node:dns/promises";
import { chmodSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { BlockList, connect, createServer as createRelay, isIP, type Server as Relay } from "node:net";

/** Where the installs find it, on their own side. */
export const RELAY_PORT = 3128;
export const SOCKET = "/gateway/socket";

const v4 = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) v4.addSubnet(net, bits, "ipv4");
/** Everything that's public in version 6 starts here. The rest is private, local or a way to write a version 4 address. */
const v6 = new BlockList();
v6.addSubnet("2000::", 3, "ipv6");
/** Version 4 addresses inside version 6 ones: 6to4 and Teredo. */
const wrapped = new BlockList();
wrapped.addSubnet("2002::", 16, "ipv6");
wrapped.addSubnet("2001::", 32, "ipv6");

/** Is this address out on the internet, and not this computer, its network or a cloud's own services? */
export function isPublic(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !v4.check(address, "ipv4");
  if (kind === 6) return v6.check(address, "ipv6") && !wrapped.check(address, "ipv6");
  return false;
}

/** The address to connect to. It's looked up once, so a name can't be public when asked and private when used. */
export async function publicAddress(host: string, find: (host: string) => Promise<Array<{ address: string }>> = (h) => lookup(h, { all: true })): Promise<string | undefined> {
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare)) return isPublic(bare) ? bare : undefined;
  const all = await find(bare).catch(() => []);
  return all.length && all.every((a) => isPublic(a.address)) ? (all.find((a) => isIP(a.address) === 4) ?? all[0]!).address : undefined;
}

const PORTS = new Set([80, 443]);

export function startGateway(socket = SOCKET, find?: Parameters<typeof publicAddress>[1]): Promise<Server> {
  const server = createServer(async (req, res) => {
    const refuse = () => res.writeHead(403, { "content-type": "text/plain" }).end("Sentinly only lets installs reach public addresses\n");
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      return refuse();
    }
    const to = url.protocol === "http:" && PORTS.has(Number(url.port || 80)) ? await publicAddress(url.hostname, find) : undefined;
    if (!to) return refuse();
    const out = request({ host: to, port: Number(url.port || 80), method: req.method, path: url.pathname + url.search, headers: { ...req.headers, host: url.host } }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    out.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.pipe(out);
  });
  server.on("connect", async (req, socket, head) => {
    socket.on("error", () => {});
    const at = /^(.+):(\d+)$/.exec(req.url ?? "");
    const to = at && PORTS.has(Number(at[2])) ? await publicAddress(at[1]!, find) : undefined;
    if (!to) return void socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const out = connect(Number(at![2]), to, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) out.write(head);
      out.pipe(socket).pipe(out);
    });
    out.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    socket.on("close", () => out.destroy());
  });
  return new Promise((ok) =>
    server.listen(socket, () => {
      // The other side runs as somebody else.
      if (process.platform !== "win32") chmodSync(socket, 0o666);
      ok(server);
    }),
  );
}

/** On the installs' side: package managers know how to use a proxy at an address, not at a socket. */
export function startRelay(port = RELAY_PORT, socket = SOCKET): Promise<Relay> {
  const server = createRelay((from) => {
    const to = connect(socket);
    from.on("error", () => to.destroy());
    to.on("error", () => from.destroy());
    from.pipe(to).pipe(from);
  });
  return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok(server)));
}
