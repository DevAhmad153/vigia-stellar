import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Bus } from "./bus.ts";
import type { Store } from "./store.ts";
import { STATIONS } from "./weather.ts";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC = join(ROOT, "public");
const FONTS = join(ROOT, "node_modules", "@fontsource-variable");
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2", ".json": "application/json", ".jsonl": "application/x-ndjson", ".svg": "image/svg+xml",
};

export type ApiDeps = {
  bus: Bus;
  store: Store;
  adminToken?: string;
  health: () => { ok: boolean; reasons: string[] };
  setChaos: (rate: number) => void;
  enqueue: (station: string, day: number, rain_dmm: number) => unknown;
  pause: (p: boolean) => void;
  extraStatic?: Record<string, string>; // url prefix -> directory (used for replay files)
};

export function createApi(d: ApiDeps): Server {
  return createServer(async (req, res) => {
    try {
      await route(d, req, res);
    } catch (e) {
      json(res, 500, { error: "internal", message: (e as Error).message });
    }
  });
}

async function route(d: ApiDeps, req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  const q = url.searchParams;
  const int = (k: string) => (q.has(k) ? Number.parseInt(q.get(k)!, 10) : undefined);

  if (req.method === "GET") {
    if (p === "/api/health") {
      const h = d.health();
      const s = d.bus.state;
      return json(res, h.ok ? 200 : 503, {
        status: h.ok ? "ok" : "degraded", reasons: h.reasons,
        uptimeSec: Math.round((Date.now() - s.process.bootAt) / 1000),
        contract: { id: s.contract.contractId, release: s.contract.release, sync: s.contract.sync },
        breaker: s.breaker, lagLedgers: s.metrics.lagLedgers, queue: d.store.jobCounts(),
      });
    }
    if (p === "/api/contract") {
      const c = d.bus.state.contract;
      return json(res, 200, { ...c, resolvedFrom: "caatinga.artifacts.json", features: { dryStreak: c.release >= 2, droughtAlerts: c.release >= 2 } });
    }
    if (p === "/api/state") return json(res, 200, d.bus.state);
    if (p === "/api/stations") {
      const sums = new Map(d.store.stationSummaries().map((s) => [s.station, s]));
      return json(res, 200, STATIONS.map((s) => ({ ...s, ...(sums.get(s.id) ?? { readings: 0 }) })));
    }
    const m = /^\/api\/stations\/([a-z_]+)\/readings$/.exec(p);
    if (m) {
      if (!STATIONS.some((s) => s.id === m[1])) return json(res, 404, { error: "unknown station" });
      return json(res, 200, d.store.readings(m[1], int("from"), int("to")).map(publicEvent));
    }
    if (p === "/api/events") {
      return json(res, 200, d.store.events({ type: q.get("type") ?? undefined, station: q.get("station") ?? undefined, contractId: q.get("contract") ?? undefined, limit: int("limit"), before: int("before") }).map(publicEvent));
    }
    if (p === "/api/jobs") return json(res, 200, d.store.jobs({ state: q.get("state") ?? undefined, limit: int("limit") }));
    if (p === "/api/metrics") return text(res, 200, prometheus(d), "text/plain; version=0.0.4");
    if (p === "/api/stream") return stream(d, req, res);
    return serveStatic(d, p, res);
  }

  if (req.method === "POST" && p.startsWith("/api/admin/")) {
    if (!authorized(d, req)) return json(res, d.adminToken ? 401 : 403, { error: d.adminToken ? "bad or missing bearer token" : "admin API disabled: set VIGIA_ADMIN_TOKEN" });
    const body = await readJson(req);
    if (p === "/api/admin/chaos") {
      const rate = Number(body.rpcFailRate);
      if (!(rate >= 0 && rate < 1)) return json(res, 400, { error: "rpcFailRate must be in [0, 1)" });
      d.setChaos(rate);
      return json(res, 200, { rpcFailRate: rate });
    }
    if (p === "/api/admin/readings") {
      const { station, day, rain_dmm } = body as { station: string; day: number; rain_dmm: number };
      if (!STATIONS.some((s) => s.id === station) || !Number.isInteger(day) || !Number.isInteger(rain_dmm) || rain_dmm < 0)
        return json(res, 400, { error: "need station (known id), day (integer), rain_dmm (non-negative integer)" });
      return json(res, 202, d.enqueue(station, day, rain_dmm));
    }
    if (p === "/api/admin/pause") {
      d.pause(Boolean(body.paused));
      return json(res, 200, { paused: Boolean(body.paused) });
    }
  }
  return json(res, 404, { error: "not found" });
}

function publicEvent(e: { payload: string } & Record<string, unknown>) {
  const { payload, ...rest } = e;
  return { ...rest, data: JSON.parse(payload) };
}

function authorized(d: ApiDeps, req: IncomingMessage): boolean {
  if (!d.adminToken) return false;
  const got = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(d.adminToken);
  return got.length === want.length && timingSafeEqual(got, want);
}

function stream(d: ApiDeps, req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  res.write(`event: snapshot\ndata: ${JSON.stringify(d.bus.state)}\n\n`);
  const on = (sig: unknown) => res.write(`event: signal\ndata: ${JSON.stringify(sig)}\n\n`);
  const ping = setInterval(() => res.write(`: ping\n\n`), 15_000);
  d.bus.on("signal", on);
  req.on("close", () => {
    clearInterval(ping);
    d.bus.off("signal", on);
  });
}

function prometheus(d: ApiDeps): string {
  const s = d.bus.state;
  const lines = [
    "# HELP vigia_jobs Readings by queue state", "# TYPE vigia_jobs gauge",
    ...Object.entries(d.store.jobCounts()).map(([k, v]) => `vigia_jobs{state="${k}"} ${v}`),
    "# TYPE vigia_retries_total counter", `vigia_retries_total ${s.metrics.retries}`,
    "# TYPE vigia_rpc_errors_total counter", `vigia_rpc_errors_total ${s.metrics.rpcErrors}`,
    "# TYPE vigia_dead_letters_total counter", `vigia_dead_letters_total ${s.metrics.deadLetters}`,
    "# TYPE vigia_events_indexed gauge", `vigia_events_indexed ${d.store.eventCount()}`,
    "# TYPE vigia_index_lag_ledgers gauge", `vigia_index_lag_ledgers ${s.metrics.lagLedgers}`,
    "# TYPE vigia_contract_release gauge", `vigia_contract_release ${s.contract.release}`,
    "# TYPE vigia_breaker_open gauge", `vigia_breaker_open ${s.breaker === "open" ? 1 : 0}`,
    "# TYPE vigia_artifact_in_sync gauge", `vigia_artifact_in_sync ${s.contract.sync === "in-sync" ? 1 : 0}`,
  ];
  return lines.join("\n") + "\n";
}

async function serveStatic(d: ApiDeps, p: string, res: ServerResponse) {
  let file: string | undefined;
  if (p === "/" || p === "/index.html") file = join(PUBLIC, "index.html");
  else if (p.startsWith("/fonts/")) file = safeJoin(FONTS, p.slice("/fonts/".length).replace(/^([^/]+)\//, "$1/files/"));
  else {
    for (const [prefix, dir] of Object.entries(d.extraStatic ?? {})) if (p.startsWith(prefix)) file = safeJoin(dir, p.slice(prefix.length));
    file ??= safeJoin(PUBLIC, p.slice(1));
  }
  if (!file) return json(res, 404, { error: "not found" });
  try {
    const body = await readFile(file);
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" }).end(body);
  } catch {
    json(res, 404, { error: "not found" });
  }
}

function safeJoin(dir: string, rel: string): string | undefined {
  const full = normalize(join(dir, decodeURIComponent(rel)));
  return full.startsWith(dir) ? full : undefined;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const c of req) {
    raw += c;
    if (raw.length > 10_000) throw new Error("body too large");
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

const json = (res: ServerResponse, code: number, body: unknown) => text(res, code, JSON.stringify(body, null, 2), "application/json");
function text(res: ServerResponse, code: number, body: string, type: string) {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" }).end(body);
}
