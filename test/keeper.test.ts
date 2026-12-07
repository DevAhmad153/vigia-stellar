import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { Bus } from "../src/bus.ts";
import { ChaosProxy } from "../src/chaos.ts";
import type { Chain, SubmitResult } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { Keeper } from "../src/keeper.ts";
import { CircuitBreaker } from "../src/retry.ts";
import { Store } from "../src/store.ts";

/** A fake chain: the keeper only sees read / send / waitFor / breaker. */
function fakeChain(opts: { onChain?: Map<string, number>; sendError?: Error; result?: SubmitResult; readError?: Error }) {
  const sent: string[] = [];
  const chain = {
    breaker: new CircuitBreaker(),
    async read(_id: string, _m: string, args: { value(): unknown }[]) {
      if (opts.readError) throw opts.readError;
      const key = `${String(args[0].value())}:${Number(args[1].value())}`;
      return opts.onChain?.get(key) ?? null;
    },
    async send(_id: string, _s: Keypair, _m: string, args: { value(): unknown }[], _t: number, beforeSend: (h: string, m: number) => void) {
      beforeSend("f".repeat(64), Math.floor(Date.now() / 1000) + 60);
      if (opts.sendError) throw opts.sendError;
      sent.push(`${String(args[0].value())}:${Number(args[1].value())}`);
      return { hash: "f".repeat(64), maxTime: 0 };
    },
    async waitFor(hash: string): Promise<SubmitResult> {
      return opts.result ?? { status: "SUCCESS", hash, ledger: 42, returnValue: true };
    },
  };
  return { chain: chain as unknown as Chain, sent };
}

function keeper(chain: Chain, store = new Store(":memory:")) {
  const bus = new Bus();
  const cfg = loadConfig({ VIGIA_PROJECT_DIR: "." } as NodeJS.ProcessEnv);
  const k = new Keeper({ cfg, store, chain, bus, signer: Keypair.random(), contractId: () => "C" });
  return { k, store, bus };
}

describe("Keeper", () => {
  it("writes a new reading and records the ledger", async () => {
    const { chain, sent } = fakeChain({});
    const { k, store } = keeper(chain);
    store.enqueue("petrolina", 100, 24);
    await k.process(store.get("petrolina:100")!);
    const j = store.get("petrolina:100")!;
    assert.deepEqual([j.state, j.outcome, j.ledger, j.tx_hash], ["confirmed", "recorded", 42, "f".repeat(64)]);
    assert.deepEqual(sent, ["petrolina:100"]);
  });

  it("does not send a reading that is already on-chain (lost local state, re-run, retry)", async () => {
    const { chain, sent } = fakeChain({ onChain: new Map([["petrolina:100", 24]]) });
    const { k, store } = keeper(chain);
    store.enqueue("petrolina", 100, 24);
    await k.process(store.get("petrolina:100")!);
    assert.equal(store.get("petrolina:100")!.outcome, "duplicate");
    assert.deepEqual(sent, [], "nothing was sent");
  });

  it("dead-letters a value that conflicts with the chain, without retrying", async () => {
    const { chain, sent } = fakeChain({ onChain: new Map([["petrolina:100", 24]]) });
    const { k, store } = keeper(chain);
    store.enqueue("petrolina", 100, 79);
    await k.process(store.get("petrolina:100")!);
    const j = store.get("petrolina:100")!;
    assert.deepEqual([j.state, j.outcome, j.attempts], ["dead", "ConflictingReading", 1]);
    assert.deepEqual(sent, []);
  });

  it("dead-letters a value the contract refuses in simulation", async () => {
    const { chain } = fakeChain({ sendError: new Error("simulation failed: HostError: Error(Contract, #2)") });
    const { k, store } = keeper(chain);
    store.enqueue("petrolina", 100, 9_999);
    await k.process(store.get("petrolina:100")!);
    assert.equal(store.get("petrolina:100")!.outcome, "ReadingTooLarge");
  });

  it("schedules a transient failure for retry with backoff", async () => {
    const { chain } = fakeChain({ readError: Object.assign(new Error("Request failed"), { response: { status: 503 } }) });
    const { k, store, bus } = keeper(chain);
    store.enqueue("petrolina", 100, 24);
    const before = Date.now();
    await k.process(store.get("petrolina:100")!);
    const j = store.get("petrolina:100")!;
    assert.equal(j.state, "retry_wait");
    assert.equal(j.attempts, 1);
    assert.ok(j.next_at >= before + 400, "waits before the next attempt");
    assert.equal(bus.state.metrics.retries, 1);
  });

  it("after a crash, settles an in-flight transaction by hash instead of re-sending", async () => {
    const { chain, sent } = fakeChain({ result: { status: "SUCCESS", hash: "a".repeat(64), ledger: 77, returnValue: true } });
    const { k, store, bus } = keeper(chain);
    store.enqueue("petrolina", 100, 24);
    store.update("petrolina:100", { state: "submitted", tx_hash: "a".repeat(64), max_time: 1 });
    await k.reconcile();
    const j = store.get("petrolina:100")!;
    assert.deepEqual([j.state, j.ledger], ["confirmed", 77]);
    assert.deepEqual(sent, []);
    assert.equal(bus.state.metrics.reconciled, 1);
  });

  it("re-queues an in-flight transaction that expired without landing", async () => {
    const { chain } = fakeChain({ result: { status: "EXPIRED", hash: "a".repeat(64) } });
    const { k, store } = keeper(chain);
    store.enqueue("petrolina", 100, 24);
    store.update("petrolina:100", { state: "submitted", tx_hash: "a".repeat(64), max_time: 1 });
    await k.reconcile();
    assert.equal(store.get("petrolina:100")!.state, "queued");
  });

  it("treats an operator correction as a new attempt that the chain then judges", async () => {
    const { chain } = fakeChain({ onChain: new Map([["petrolina:100", 24]]) });
    const { k, store } = keeper(chain);
    store.enqueue("petrolina", 100, 24);
    store.update("petrolina:100", { state: "confirmed", outcome: "recorded" });
    const r = k.enqueueManual("petrolina", 100, 80);
    assert.equal(r.correction, true);
    await k.process(store.get("petrolina:100")!);
    assert.equal(store.get("petrolina:100")!.outcome, "ConflictingReading");
  });
});

describe("ChaosProxy", () => {
  it("passes requests through at rate 0 and breaks every request at rate ~1", async () => {
    const upstream = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ echo: body })));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const proxy = new ChaosProxy(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`);
    const url = await proxy.start();
    const ok = await fetch(url, { method: "POST", body: "hi" }).then((r) => r.json());
    assert.deepEqual(ok, { echo: "hi" });

    proxy.failRate = 0.999;
    let failures = 0;
    for (let i = 0; i < 10; i++) {
      try {
        const r = await fetch(url, { method: "POST", body: "x" });
        if (!r.ok) failures++;
      } catch {
        failures++;
      }
    }
    assert.equal(failures, 10);
    assert.equal(proxy.injected, 10);
    proxy.stop();
    upstream.close();
  });
});
