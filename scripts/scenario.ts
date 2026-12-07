/**
 * The recorded demo: drives a real vigia process against testnet through the
 * situations a keeper has to survive, and records everything.
 *
 *   1. cold start, backfill from Open-Meteo
 *   2. chaos: a share of RPC calls fail (503 / reset / 429) for a while
 *   3. hard kill (TerminateProcess / SIGKILL) right after a transaction is sent, then restart
 *   4. two readings the contract must refuse: a conflicting value and an implausible one
 *   5. `ctg upgrade oracle` to release 2 while the service keeps running
 *   6. drain, query the API, graceful shutdown
 *
 * Output: media/session.jsonl (every signal), media/scenario.log (this script's
 * timeline, including the ctg upgrade output) and media/api/*.json.
 *
 * usage: node scripts/scenario.ts   (needs the vigia-admin and vigia-reporter identities)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MEDIA = `${ROOT}media`;
const PORT = 8790;
const TOKEN = `scenario-${randomBytes(24).toString("hex")}`;
const BASE = `http://127.0.0.1:${PORT}`;
const CTG = fileURLToPath(import.meta.resolve("@caatinga/cli"));

mkdirSync(`${MEDIA}/api`, { recursive: true });
for (const f of ["session.jsonl", "scenario.log"]) rmSync(`${MEDIA}/${f}`, { force: true });
rmSync(`${ROOT}data/demo.db`, { force: true });
rmSync(`${ROOT}data/demo.db-wal`, { force: true });
rmSync(`${ROOT}data/demo.db-shm`, { force: true });

const log = (msg: string) => {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log(line);
  appendFileSync(`${MEDIA}/scenario.log`, line + "\n");
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let svc: ChildProcess | undefined;
let onLine: ((l: string) => void) | undefined;

function startService(): Promise<void> {
  svc = spawn(process.execPath, ["src/main.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      VIGIA_DB: "data/demo.db",
      VIGIA_RECORD: "media/session.jsonl",
      VIGIA_ADMIN_TOKEN: TOKEN,
      VIGIA_BACKFILL_DAYS: "14",
      VIGIA_CHAIN_CHECK_EVERY_MS: "5000",
      VIGIA_INDEX_EVERY_MS: "3000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buf = "";
  svc.stdout!.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      onLine?.(line);
    }
  });
  svc.stderr!.on("data", (d) => process.stderr.write(d));
  return waitFor(async () => (await fetch(`${BASE}/api/health`).catch(() => null)) !== null, 60_000);
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, everyMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(everyMs);
  }
  throw new Error("timed out waiting");
}

const admin = (path: string, body: unknown) =>
  fetch(`${BASE}/api/admin/${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const get = (path: string) => fetch(`${BASE}${path}`).then(async (r) => ({ status: r.status, body: await r.json() }));
const counts = async () => (await get("/api/health")).body.queue as Record<string, number>;

function ctg(args: string[], env: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CTG, ...args], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const out = (d: Buffer) => String(d).split(/\r?\n/).filter((l) => l.trim()).forEach((l) => log(`  ctg | ${l}`));
    p.stdout.on("data", out);
    p.stderr.on("data", out);
    p.on("close", (code) => resolve(code ?? 1));
  });
}

// ------------------------------------------------------------------ run
log("scenario: start vigia (fresh local database, 14-day backfill)");
await startService();
log("scenario: service is up");

await sleep(50_000);
log(`scenario: queue ${JSON.stringify(await counts())}`);

log("scenario: chaos on, 45% of RPC requests fail (503 / connection reset / 429)");
await admin("chaos", { rpcFailRate: 0.45 });
await sleep(30_000);
log("scenario: chaos up to 85% for 15 s to trip the circuit breaker");
await admin("chaos", { rpcFailRate: 0.85 });
await sleep(15_000);
await admin("chaos", { rpcFailRate: 0 });
log("scenario: chaos off");
await sleep(15_000);

log("scenario: waiting for a transaction to be in flight, then killing the process (no shutdown hook runs)");
await new Promise<void>((resolve) => {
  onLine = (l) => {
    if (l.includes('"signal":"job"') && l.includes('"sent":true')) {
      const key = /"key":"([^"]+)"/.exec(l)?.[1];
      svc!.kill("SIGKILL");
      onLine = undefined;
      log(`scenario: killed pid ${svc!.pid} with ${key} in flight`);
      resolve();
    }
  };
});
await sleep(4_000);
log("scenario: restarting vigia on the same database");
await startService();
log("scenario: service is back");
await sleep(20_000);

log("scenario: operator submits two readings the contract must refuse");
const anyConfirmed = (await get("/api/jobs?state=confirmed&limit=1")).body[0];
log(`  conflicting value for ${anyConfirmed.key}: ${anyConfirmed.rain_dmm} on chain, sending ${anyConfirmed.rain_dmm + 55}`);
await admin("readings", { station: anyConfirmed.station, day: anyConfirmed.day, rain_dmm: anyConfirmed.rain_dmm + 55 });
await admin("readings", { station: anyConfirmed.station, day: anyConfirmed.day - 30, rain_dmm: 9_999 });
log(`  implausible value: ${anyConfirmed.station} day ${anyConfirmed.day - 30} = 999.9 mm`);
await sleep(15_000);

log("scenario: building release 2 and running `ctg upgrade oracle` while vigia keeps running");
const before = (await get("/api/contract")).body;
log(`  before: contract ${before.contractId} release ${before.release} wasm ${before.wasmHash}`);
const code = await ctg(["upgrade", "oracle", "--source", "vigia-admin"], { ORACLE_RELEASE: "2" });
log(`scenario: ctg upgrade exited ${code}`);
await waitFor(async () => (await get("/api/contract")).body.release === 2, 90_000);
const after = (await get("/api/contract")).body;
log(`  after:  contract ${after.contractId} release ${after.release} wasm ${after.wasmHash}`);

log("scenario: letting the keeper drain the queue on release 2");
await waitFor(async () => {
  const c = await counts();
  return !c.queued && !c.retry_wait && !c.submitted;
}, 12 * 60_000, 3_000);
await sleep(8_000);

for (const [name, path] of [
  ["health", "/api/health"],
  ["contract", "/api/contract"],
  ["stations", "/api/stations"],
  ["events", "/api/events?limit=8"],
  ["droughts", "/api/events?type=drought&limit=8"],
  ["dead", "/api/jobs?state=dead"],
  ["readings-petrolina", "/api/stations/petrolina/readings"],
] as const) {
  writeFileSync(`${MEDIA}/api/${name}.json`, JSON.stringify(await get(path), null, 2));
}
const metrics = await fetch(`${BASE}/api/metrics`).then((r) => r.text());
writeFileSync(`${MEDIA}/api/metrics.txt`, metrics);
log(`scenario: final queue ${JSON.stringify(await counts())}`);

log("scenario: stopping the service");
svc!.kill("SIGTERM");
await sleep(3_000);
if (svc!.exitCode === null) svc!.kill("SIGKILL");
log("scenario: done");
