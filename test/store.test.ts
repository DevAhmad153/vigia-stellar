import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Store } from "../src/store.ts";

describe("Store", () => {
  it("enqueues each (station, day) exactly once", () => {
    const s = new Store(":memory:");
    assert.equal(s.enqueue("petrolina", 100, 12), true);
    assert.equal(s.enqueue("petrolina", 100, 99), false, "a second feed value for the same day is ignored");
    assert.equal(s.get("petrolina:100")!.rain_dmm, 12);
    assert.deepEqual(s.jobCounts(), { queued: 1 });
  });

  it("hands out the oldest day first and respects retry times", () => {
    const s = new Store(":memory:");
    s.enqueue("b", 102, 1);
    s.enqueue("a", 101, 1);
    s.enqueue("c", 101, 1);
    assert.equal(s.nextReady()!.key, "a:101");
    s.update("a:101", { state: "retry_wait", next_at: 5_000 });
    assert.equal(s.nextReady(1_000)!.key, "c:101");
    s.update("c:101", { state: "confirmed" });
    assert.equal(s.nextReady(1_000)!.key, "b:102");
    assert.equal(s.nextReady(6_000)!.key, "a:101");
  });

  it("lists in-flight transactions for crash recovery", () => {
    const s = new Store(":memory:");
    s.enqueue("a", 1, 1);
    s.update("a:1", { state: "submitted", tx_hash: "ab".repeat(32), max_time: 123 });
    assert.equal(s.inFlight()[0].tx_hash, "ab".repeat(32));
  });

  it("indexes each RPC event once", () => {
    const s = new Store(":memory:");
    const e = { id: "1-0", contract_id: "C", ledger: 5, closed_at: "t", tx_hash: "h", type: "reading", station: "a", day: 1, rain_dmm: 2, dry_streak: null, schema: 1, payload: "[1,2]" };
    assert.equal(s.addEvent(e), true);
    assert.equal(s.addEvent(e), false);
    assert.equal(s.eventCount(), 1);
    assert.equal(s.readings("a")[0].rain_dmm, 2);
  });

  it("stores the event cursor", () => {
    const s = new Store(":memory:");
    s.setKv("events.cursor", "abc");
    s.setKv("events.cursor", "def");
    assert.equal(s.getKv("events.cursor"), "def");
  });
});
