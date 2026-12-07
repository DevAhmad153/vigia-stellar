import { loadConfig as loadCaatingaConfig, resolveNetwork } from "@caatinga/core";
import { createApi } from "./api.ts";
import { ArtifactWatcher, resolveContract, type ResolvedContract } from "./artifacts.ts";
import { Bus } from "./bus.ts";
import { Chain } from "./chain.ts";
import { ChaosProxy } from "./chaos.ts";
import { loadConfig } from "./config.ts";
import { Indexer } from "./indexer.ts";
import { Keeper } from "./keeper.ts";
import { loadSigner } from "./keys.ts";
import { CircuitBreaker } from "./retry.ts";
import { Store } from "./store.ts";

const cfg = loadConfig();
const bus = new Bus(cfg.recordPath);
bus.emitSignal("boot", { pid: process.pid, network: cfg.network, contractName: cfg.contractName });

// 1. Network and contract come from Caatinga's own files, never from code.
const caatinga = await loadCaatingaConfig({ cwd: cfg.projectDir });
const network = resolveNetwork(caatinga, cfg.network);
let contract: ResolvedContract = await resolveContract(cfg.projectDir, cfg.network, cfg.contractName);
const artifactPayload = (c: ResolvedContract, change?: unknown) => ({ contractId: c.contractId, wasmHash: c.wasmHash, deployedAt: c.deployedAt, history: c.history, ...(change ? { change } : {}) });
bus.emitSignal("artifact", artifactPayload(contract));

// 2. RPC goes through the chaos proxy (a pass-through unless a fail rate is set).
const proxy = new ChaosProxy(network.config.rpcUrl, cfg.chaosRpcFailRate);
const rpcUrl = await proxy.start();
const breaker = new CircuitBreaker(5, 12_000);
breaker.onChange = (state) => bus.emitSignal("breaker", { state });
const chain = new Chain(rpcUrl, network.config.networkPassphrase, bus, breaker);
if (cfg.chaosRpcFailRate) bus.emitSignal("chaos", { rpcFailRate: cfg.chaosRpcFailRate });

// 3. The reporter key must be the one the contract trusts, or nothing is written.
const { signer, source } = loadSigner(cfg);
const onChainReporter = (await chain.read(contract.contractId, "reporter", [], signer.publicKey())) as string;
if (onChainReporter !== signer.publicKey()) {
  bus.log("error", `refusing to start: key ${signer.publicKey()} (${source}) is not the contract's reporter ${onChainReporter}`);
  process.exit(2);
}
bus.log("info", `reporter key loaded from ${source}`, { publicKey: signer.publicKey() });

const store = new Store(cfg.dbPath);

// 4. Watch the chain: which WASM is really running, and which release it is.
let lastChainHash = "";
async function checkChain() {
  try {
    const [wasmHash, release, ledger] = await Promise.all([
      chain.wasmHashOnChain(contract.contractId),
      chain.read(contract.contractId, "release", [], signer.publicKey()) as Promise<number>,
      chain.latestLedger(),
    ]);
    const sync = wasmHash === contract.wasmHash ? "in-sync" : "drift";
    if (lastChainHash && wasmHash !== lastChainHash) {
      bus.emitSignal("lifecycle", { kind: "chain-upgrade", title: `Network now runs release ${release}`, detail: `on-chain wasm ${wasmHash.slice(0, 8)}…; no restart needed` });
    }
    if (sync === "drift") {
      bus.log("warn", "on-chain WASM differs from caatinga.artifacts.json; trusting the chain for reads until the artifact catches up", { chain: wasmHash, artifact: contract.wasmHash });
    }
    lastChainHash = wasmHash;
    bus.emitSignal("chain", { wasmHash, release: Number(release), sync, ledger });
  } catch (e) {
    bus.log("warn", "chain check failed", { error: (e as Error).message });
  }
}
await checkChain();
const chainTimer = setInterval(checkChain, cfg.chainCheckEveryMs);

// 5. Artifact changes retarget everything on the fly.
const watcher = new ArtifactWatcher(
  cfg.projectDir,
  contract,
  (next, change) => {
    contract = next;
    bus.emitSignal("artifact", artifactPayload(next, change));
    void checkChain();
  },
  (e) => bus.log("warn", `artifact read failed; keeping ${contract.contractId}`, { error: e.message }),
);
watcher.start();

const keeper = new Keeper({ cfg, store, chain, bus, signer, contractId: () => contract.contractId });
const indexer = new Indexer({
  chain,
  store,
  bus,
  // Follow the current contract and the ones it replaced, so history stays queryable.
  contractIds: () => [contract.contractId, ...contract.history.map((h) => h.contractId).reverse()].filter((v, i, a) => a.indexOf(v) === i),
  startLedger: async () => {
    const latest = await chain.latestLedger();
    const ageSec = (Date.now() - Date.parse(contract.history[0]?.deployedAt ?? contract.deployedAt)) / 1000;
    return Math.max(2, latest - Math.ceil(ageSec / 5) - 200);
  },
});

const health = () => {
  const reasons: string[] = [];
  const s = bus.state;
  if (s.breaker === "open") reasons.push("RPC circuit open");
  if (s.contract.sync === "drift") reasons.push("artifact and chain disagree on the WASM");
  if (s.metrics.lagLedgers > 120) reasons.push(`indexer ${s.metrics.lagLedgers} ledgers behind`);
  return { ok: reasons.length === 0, reasons };
};

const api = createApi({
  bus,
  store,
  adminToken: cfg.adminToken,
  health,
  setChaos: (rate) => {
    proxy.failRate = rate;
    bus.emitSignal("chaos", { rpcFailRate: rate });
  },
  enqueue: (station, day, rain) => keeper.enqueueManual(station, day, rain),
  pause: (p) => keeper.pause(p),
  extraStatic: process.env.VIGIA_REPLAY_DIR ? { "/replay/": process.env.VIGIA_REPLAY_DIR } : undefined,
});
await new Promise<void>((r) => api.listen(cfg.port, cfg.host, r));
bus.log("info", `vigia listening on http://${cfg.host}:${cfg.port}`, { contract: contract.contractId, network: cfg.network });

indexer.start(cfg.indexEveryMs);
await keeper.start();

setInterval(() => {
  const c = store.jobCounts();
  bus.emitSignal("metrics", { queued: (c.queued ?? 0) + (c.retry_wait ?? 0), inFlight: c.submitted ?? 0 });
}, 2_000).unref();

// 6. Graceful shutdown: finish the job in hand, then close.
let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  bus.log("info", `${signal}: draining`);
  clearInterval(chainTimer);
  watcher.stop();
  indexer.stop();
  await Promise.race([keeper.stop(), new Promise((r) => setTimeout(r, 20_000))]);
  api.close();
  proxy.stop();
  store.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

