import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { backoffMs, CircuitBreaker, classify, ClassifiedError, withRetry } from "../src/retry.ts";

describe("classify", () => {
  it("treats contract errors as permanent and names them", () => {
    const e = classify(new Error("HostError: Error(Contract, #1)\nEvent log ..."));
    assert.equal(e.kind, "permanent");
    assert.equal(e.code, "ConflictingReading");
    assert.equal(classify(new Error("Error(Contract, #2)")).code, "ReadingTooLarge");
  });
  it("recognises sequence, fee, auth and network failures", () => {
    assert.equal(classify(new Error("txBadSeq")).kind, "bad-seq");
    assert.equal(classify(new Error("txInsufficientFee")).kind, "fee");
    assert.equal(classify(new Error("Error(Auth, InvalidAction)")).kind, "permanent");
    assert.equal(classify(Object.assign(new Error("Request failed"), { response: { status: 503 } })).kind, "transient");
    assert.equal(classify(Object.assign(new Error("Request failed"), { response: { status: 429 } })).kind, "transient");
    assert.equal(classify(new Error("socket hang up")).kind, "transient");
    assert.equal(classify(Object.assign(new Error("x"), { code: "ECONNRESET" })).kind, "transient");
  });
  it("leaves unrecognised errors as unknown (bounded retries)", () => {
    assert.equal(classify(new Error("something odd")).kind, "unknown");
  });
});

describe("backoffMs", () => {
  it("grows exponentially, is jittered within [ceiling/2, ceiling], and is capped", () => {
    for (let a = 1; a <= 10; a++) {
      const ceiling = Math.min(30_000, 800 * 2 ** (a - 1));
      assert.equal(backoffMs(a, 800, 30_000, () => 0), ceiling / 2);
      assert.equal(backoffMs(a, 800, 30_000, () => 1), ceiling);
    }
    assert.equal(backoffMs(20, 800, 30_000, () => 1), 30_000);
  });
});

describe("CircuitBreaker", () => {
  it("opens after the threshold, half-opens after cooling, closes on success", () => {
    let t = 0;
    const seen: string[] = [];
    const b = new CircuitBreaker(3, 1_000, () => t);
    b.onChange = (s) => seen.push(s);
    b.failure();
    b.failure();
    assert.equal(b.canPass(), true);
    b.failure();
    assert.equal(b.state, "open");
    assert.equal(b.canPass(), false);
    t = 999;
    assert.equal(b.canPass(), false);
    t = 1_000;
    assert.equal(b.canPass(), true);
    assert.equal(b.state, "half-open");
    b.failure(); // a failed probe re-opens at once
    assert.equal(b.state, "open");
    t = 2_100;
    assert.equal(b.canPass(), true);
    b.success();
    assert.deepEqual(seen, ["open", "half-open", "open", "half-open", "closed"]);
  });
});

describe("withRetry", () => {
  const noSleep = async () => {};
  it("retries transient failures and returns the eventual result", async () => {
    let n = 0;
    const retries: number[] = [];
    const out = await withRetry(
      async () => {
        if (++n < 3) throw Object.assign(new Error("boom"), { response: { status: 502 } });
        return "ok";
      },
      { attempts: 5, sleep: noSleep, onRetry: (r) => retries.push(r.attempt) },
    );
    assert.equal(out, "ok");
    assert.deepEqual(retries, [1, 2]);
  });
  it("never retries a permanent failure", async () => {
    let n = 0;
    await assert.rejects(
      withRetry(async () => {
        n++;
        throw new Error("Error(Contract, #1)");
      }, { attempts: 5, sleep: noSleep }),
      (e: ClassifiedError) => e.code === "ConflictingReading",
    );
    assert.equal(n, 1);
  });
  it("gives up after the attempt budget", async () => {
    let n = 0;
    await assert.rejects(withRetry(async () => { n++; throw new Error("ETIMEDOUT"); }, { attempts: 3, sleep: noSleep }));
    assert.equal(n, 3);
  });
  it("retries a stale sequence number immediately (no backoff)", async () => {
    const delays: number[] = [];
    let n = 0;
    await withRetry(async () => { if (++n === 1) throw new Error("txBadSeq"); return 1; }, { sleep: noSleep, onRetry: (r) => delays.push(r.delayMs) });
    assert.deepEqual(delays, [0]);
  });
  it("feeds the circuit breaker and waits while it is open", async () => {
    let t = 0;
    const b = new CircuitBreaker(2, 10_000, () => t);
    const codes: string[] = [];
    let n = 0;
    const out = await withRetry(
      async () => {
        if (++n <= 2) throw new Error("ECONNRESET");
        return "recovered";
      },
      { attempts: 6, breaker: b, rand: () => 0, sleep: async (ms) => { t += ms; }, onRetry: (r) => codes.push(String(r.error.code)) },
    );
    assert.equal(out, "recovered");
    assert.equal(n, 3, "no call was made while the breaker was open");
    assert.ok(codes.includes("breaker-open"), `waited for the breaker: ${codes}`);
    assert.equal(b.state, "closed");
  });
});
