// The only way out of the sandbox network (design 12.1): an HTTP proxy that serves
// the hosts named in ALLOW and refuses everything else. No dependencies; the
// orchestrator starts it with `node -e` in a container of its own (src/sandbox.ts).
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");

const PORT = 3128;
const allow = new Set(process.env.ALLOW.split(",").filter(Boolean));

// Listen only on the sandbox network, so the proxy cannot be used from the other side.
const [subnet, prefix] = process.env.LISTEN_SUBNET.split("/");
const sandboxNet = new net.BlockList();
sandboxNet.addSubnet(subnet, Number(prefix));
const address = Object.values(os.networkInterfaces()).flat().find((i) => i.family === "IPv4" && sandboxNet.check(i.address))?.address;
if (!address) throw new Error(`No interface in ${process.env.LISTEN_SUBNET}`);

const allowed = (host, port, expected) => port === expected && allow.has(host.toLowerCase());

// A broken connection must never take the proxy down with it.
process.on("uncaughtException", (e) => console.error(e));

const server = http.createServer((req, res) => {
  const url = URL.canParse(req.url) ? new URL(req.url) : null;
  if (!url || url.protocol !== "http:" || !allowed(url.hostname, url.port || "80", "80")) {
    res.writeHead(403).end();
    return;
  }
  const upstream = http.request(
    { host: url.hostname, port: 80, method: req.method, path: url.pathname + url.search, headers: req.headers },
    (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    },
  );
  upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
  req.pipe(upstream);
});

server.on("connect", (req, client, head) => {
  let upstream;
  client.on("error", () => upstream?.destroy());
  const [, host, port] = /^([^:]+):(\d+)$/.exec(req.url) ?? [];
  if (!host || !allowed(host, port, "443")) {
    client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  upstream = net.connect(443, host, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.destroy());
});

server.listen(PORT, address, () => console.log(`listening on ${address}:${PORT}`));
