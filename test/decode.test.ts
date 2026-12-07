import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeEvent } from "../src/indexer.ts";
import { dayNumber, parseOpenMeteo } from "../src/weather.ts";

const ev = (topic: unknown[], value: unknown) => ({ id: "1", ledger: 9, ledgerClosedAt: "t", txHash: "h", contractId: "C", topic, value });

describe("decodeEvent", () => {
  it("reads release-1 readings as schema 1", () => {
    const d = decodeEvent(ev(["reading", "petrolina"], [20790, 24]));
    assert.deepEqual([d.type, d.station, d.day, d.rain_dmm, d.dry_streak, d.schema], ["reading", "petrolina", 20790, 24, null, 1]);
  });
  it("reads release-2 readings (with dry streak) as schema 2", () => {
    const d = decodeEvent(ev(["reading", "mossoro"], [20791, 0, 3]));
    assert.deepEqual([d.type, d.dry_streak, d.schema], ["reading", 3, 2]);
  });
  it("reads drought and upgrade events", () => {
    assert.deepEqual(decodeEvent(ev(["drought", "crato"], [20795, 5])).dry_streak, 5);
    const u = decodeEvent(ev(["upgrading"], [1, new Uint8Array([0xab, 0xcd])]));
    assert.equal(u.type, "upgrading");
    assert.deepEqual(JSON.parse(u.payload), [1, "abcd"]);
  });
  it("keeps unknown events instead of dropping them", () => {
    assert.equal(decodeEvent(ev(["future_thing"], [1n])).schema, 0);
  });
});

describe("parseOpenMeteo", () => {
  it("keeps completed days only, in tenths of a millimetre", () => {
    const body = { daily: { time: ["2026-12-04", "2026-12-05", "2026-12-06"], precipitation_sum: [2.4, null, 0.04] } };
    const out = parseOpenMeteo("petrolina", body, "2026-12-06");
    assert.deepEqual(out, [{ station: "petrolina", day: dayNumber("2026-12-04"), rain_dmm: 24 }]);
  });
  it("rejects a payload without daily data", () => {
    assert.throws(() => parseOpenMeteo("x", { hourly: {} }, "2026-12-06"));
  });
  it("numbers days from the Unix epoch", () => {
    assert.equal(dayNumber("1970-01-02"), 1);
    assert.equal(dayNumber("2026-12-04"), 20791);
  });
});
