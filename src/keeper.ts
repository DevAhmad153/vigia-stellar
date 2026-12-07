import { nativeToScVal, type Keypair } from "@stellar/stellar-sdk";
import type { Bus } from "./bus.ts";
import type { Chain, SubmitResult } from "./chain.ts";
import type { Config } from "./config.ts";
import { backoffMs, classify, ClassifiedError, withRetry } from "./retry.ts";
import type { Job, Store } from "./store.ts";
import { fetchRain, STATIONS, type Station } from "./weather.ts";

type Deps = {
  cfg: Config;
  store: Store;
  chain: Chain;
  bus: Bus;
  signer: Keypair;
  contractId: () => string;
  fetchRain?: typeof fetchRain;
};

/**
 * Turns off-chain rainfall into on-chain readings, exactly once per (station, day).
 *
 * Three layers keep writes idempotent:
 *  1. the job table's primary key is the reading's identity, so a day is queued once;
 *  2. before signing, the keeper reads the contract: a value already on chain is
 *     never sent again (and a different one is dead-lettered as a conflict);
 *  3. the transaction hash is persisted before it is sent, so after a crash the
 *     keeper looks the transaction up instead of sending a second one.
 * The contract is the backstop: an identical re-send is a no-op returning false.
 */
export class Keeper {
  readonly d: Deps;
  #stopping = false;
  #busy: Promise<void> = Promise.resolve();
  #weatherTimer?: NodeJS.Timeout;
  #paused = false;

  constructor(d: Deps) {
    this.d = d;
  }

  get stations(): Station[] {
    return STATIONS;
  }

  pause(p: boolean) {
    this.#paused = p;
    this.d.bus.emitSignal("lifecycle", { kind: p ? "pause" : "resume", title: p ? "Keeper paused" : "Keeper resumed", detail: "" });
  }

  async start() {
    this.d.bus.emitSignal("stations", { list: STATIONS });
    for (const j of this.d.store.jobs({ limit: 400 }).reverse()) this.#emitJob(j);
    await this.reconcile();
    void this.pollWeather();
    this.#weatherTimer = setInterval(() => void this.pollWeather(), this.d.cfg.weatherEveryMs);
    void this.#loop();
  }

  async stop() {
    this.#stopping = true;
    clearInterval(this.#weatherTimer);
    await this.#busy;
  }

  /** Enqueue a reading by hand (operator correction). Same idempotency rules as the feed. */
  enqueueManual(station: string, day: number, rain_dmm: number): { queued: boolean; correction: boolean; job: Job } {
    const key = `${station}:${day}`;
    const existing = this.d.store.get(key);
    if (existing && existing.rain_dmm !== rain_dmm && existing.state !== "submitted") {
      // A correction to a known day goes through the same path; the contract decides.
      const job = this.d.store.update(key, { rain_dmm, state: "queued", attempts: 0, next_at: 0, tx_hash: null, max_time: null, outcome: null, last_error: null, ledger: null });
      this.#emitJob(job);
      return { queued: true, correction: true, job };
    }
    const queued = this.d.store.enqueue(station, day, rain_dmm);
    const job = this.d.store.get(key)!;
    if (queued) this.#emitJob(job);
    return { queued, correction: false, job };
  }

  async pollWeather() {
    const get = this.d.fetchRain ?? fetchRain;
    let added = 0;
    for (const st of STATIONS) {
      try {
        const days = await withRetry(() => get(st, this.d.cfg.backfillDays), {
          attempts: 4,
          onRetry: ({ attempt, delayMs, error }) =>
            this.d.bus.emitSignal("retry", { scope: `open-meteo ${st.id}`, attempt, delayMs, kind: error.kind, code: error.code, message: error.message }),
        });
        for (const r of days) {
          if (this.d.store.enqueue(r.station, r.day, r.rain_dmm)) {
            added++;
            this.#emitJob(this.d.store.get(`${r.station}:${r.day}`)!);
          }
        }
      } catch (e) {
        this.d.bus.log("warn", `weather feed for ${st.id} unavailable, will try next cycle`, { error: (e as Error).message });
      }
    }
    if (added) this.d.bus.log("info", `queued ${added} new readings from Open-Meteo`);
  }

  /** After a restart: settle every transaction that was sent but never confirmed locally. */
  async reconcile() {
    const inflight = this.d.store.inFlight();
    if (!inflight.length) return;
    this.d.bus.emitSignal("lifecycle", {
      kind: "reconcile",
      title: `Reconciling ${inflight.length} in-flight transaction${inflight.length > 1 ? "s" : ""}`,
      detail: "looked up by hash, never re-sent blindly",
    });
    for (const job of inflight) {
      const r = await this.d.chain.waitFor(job.tx_hash!, job.max_time ?? 0);
      this.#settle(job, r, true);
    }
  }

  async #loop() {
    while (!this.#stopping) {
      if (this.#paused || !this.d.chain.breaker.canPass()) {
        await sleep(this.d.cfg.workerIdleMs);
        continue;
      }
      const job = this.d.store.nextReady();
      if (!job) {
        await sleep(this.d.cfg.workerIdleMs);
        continue;
      }
      this.#busy = this.process(job);
      await this.#busy;
    }
  }

  async process(job: Job) {
    const { store, chain, signer, cfg, bus } = this.d;
    const contractId = this.d.contractId();
    const attempt = job.attempts + 1;
    const args = [nativeToScVal(job.station, { type: "symbol" }), nativeToScVal(job.day, { type: "u32" }), nativeToScVal(job.rain_dmm, { type: "u32" })];
    try {
      const onChain = (await chain.read(contractId, "reading", args.slice(0, 2), signer.publicKey())) as number | null | undefined;
      if (onChain !== null && onChain !== undefined) {
        if (onChain === job.rain_dmm) {
          this.#emitJob(store.update(job.key, { state: "confirmed", outcome: "duplicate", attempts: attempt, contract_id: contractId, last_error: null }));
          return;
        }
        throw new ClassifiedError("permanent", `chain already holds ${onChain} for this day`, "ConflictingReading");
      }

      const { hash, maxTime } = await chain.send(contractId, signer, "report", args, cfg.txTimeoutSec, (hash, maxTime) => {
        this.#emitJob(store.update(job.key, { state: "submitted", tx_hash: hash, max_time: maxTime, attempts: attempt, contract_id: contractId }));
      });

      bus.emitSignal("job", { key: job.key, station: job.station, day: job.day, rain_dmm: job.rain_dmm, state: "submitted", sent: true, txHash: hash, attempts: attempt });

      if (cfg.crashAfterSend) {
        bus.emitSignal("lifecycle", { kind: "crash", title: "Process killed right after sending a transaction", detail: `tx ${hash.slice(0, 10)}… is in flight, not yet confirmed locally` });
        process.exit(137);
      }

      const r = await chain.waitFor(hash, maxTime);
      this.#settle(store.get(job.key)!, r, false);
    } catch (raw) {
      const err = classify(raw);
      const now = Date.now();
      if (err.kind === "permanent" || attempt >= cfg.maxAttempts) {
        const reason = err.kind === "permanent" ? err.code ?? err.message : `gave up after ${attempt} attempts: ${err.message}`;
        this.#emitJob(store.update(job.key, { state: "dead", attempts: attempt, outcome: err.code ?? "error", last_error: reason }));
        bus.log("error", `dead-lettered ${job.key}: ${reason}`);
        return;
      }
      const delay = err.kind === "bad-seq" || err.kind === "fee" ? 0 : backoffMs(attempt);
      this.#emitJob(store.update(job.key, { state: "retry_wait", attempts: attempt, next_at: now + delay, last_error: `${err.kind}: ${err.message}` }));
      bus.emitSignal("retry", { scope: `job ${job.key}`, attempt, delayMs: delay, kind: err.kind, code: err.code, message: err.message });
    }
  }

  #settle(job: Job, r: SubmitResult, reconciled: boolean) {
    const { store, bus } = this.d;
    if (r.status === "SUCCESS") {
      const outcome = r.returnValue === false ? "duplicate" : "recorded";
      this.#emitJob(store.update(job.key, { state: "confirmed", outcome, ledger: r.ledger, last_error: null }), reconciled);
      if (reconciled)
        bus.emitSignal("lifecycle", { kind: "reconciled", title: `${job.key} was already confirmed in ledger ${r.ledger}`, detail: `tx ${r.hash.slice(0, 10)}… found by hash; nothing re-sent` });
      return;
    }
    if (r.status === "EXPIRED") {
      // Past its time bound and not on the ledger: it can never land, so sending a fresh one is safe.
      this.#emitJob(store.update(job.key, { state: "queued", tx_hash: null, max_time: null, next_at: 0, last_error: "previous tx expired unseen" }), reconciled);
      if (reconciled) bus.emitSignal("lifecycle", { kind: "reconciled", title: `${job.key}: in-flight tx expired`, detail: "safe to send again" });
      return;
    }
    const err = classify(new Error(r.code));
    const attempt = job.attempts;
    if (attempt >= this.d.cfg.maxAttempts) {
      this.#emitJob(store.update(job.key, { state: "dead", outcome: r.code, last_error: `failed on ledger ${r.ledger}: ${r.code}` }), reconciled);
      return;
    }
    this.#emitJob(store.update(job.key, { state: "retry_wait", next_at: Date.now() + backoffMs(attempt), last_error: `${err.kind}: tx failed on ledger ${r.ledger} (${r.code})` }), reconciled);
  }

  #emitJob(j: Job, reconciled = false) {
    this.d.bus.emitSignal("job", {
      key: j.key, station: j.station, day: j.day, rain_dmm: j.rain_dmm, state: j.state, attempts: j.attempts,
      txHash: j.tx_hash, ledger: j.ledger, outcome: j.outcome, error: j.last_error, contractId: j.contract_id,
      ...(reconciled ? { reconciled: true } : {}),
    });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
