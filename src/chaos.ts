import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local HTTP proxy in front of Soroban RPC. With `failRate` = 0 it is a
 * transparent pass-through. Above 0 it sabotages that share of requests the way
 * real networks do: a 503, a dropped connection, or a 429. The SDK sees real
 * HTTP failures, so the retry path being exercised is the production one.
 */
export class ChaosProxy {
  failRate: number;
  readonly upstream: string;
  #server?: Server;
  injected = 0;
  passed = 0;
  rand: () => number;

  constructor(upstream: string, failRate = 0, rand: () => number = Math.random) {
    this.upstream = upstream;
    this.failRate = failRate;
    this.rand = rand;
  }

  async start(): Promise<string> {
    this.#server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (this.failRate > 0 && this.rand() < this.failRate) {
        this.injected++;
        const roll = this.rand();
        if (roll < 0.4) {
          res.writeHead(503, { "content-type": "text/plain" }).end("chaos: upstream unavailable");
        } else if (roll < 0.7) {
          req.socket.destroy(); // client sees ECONNRESET / socket hang up
        } else {
          res.writeHead(429, { "content-type": "text/plain", "retry-after": "1" }).end("chaos: rate limited");
        }
        return;
      }
      this.passed++;
      try {
        const upstream = await fetch(this.upstream, {
          method: req.method,
          headers: { "content-type": req.headers["content-type"] ?? "application/json" },
          body: chunks.length ? Buffer.concat(chunks) : undefined,
          signal: AbortSignal.timeout(30_000),
        });
        const body = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" }).end(body);
      } catch {
        res.writeHead(502, { "content-type": "text/plain" }).end("proxy: upstream unreachable");
      }
    });
    await new Promise<void>((r) => this.#server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  stop() {
    this.#server?.close();
  }
}
