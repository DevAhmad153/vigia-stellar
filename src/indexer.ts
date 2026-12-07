import { scValToNative, type rpc } from "@stellar/stellar-sdk";
import type { Bus } from "./bus.ts";
import type { Chain } from "./chain.ts";
import type { IndexedEvent, Store } from "./store.ts";

/**
 * Decode one contract event. Release 1 and release 2 publish `reading` with
 * different payload lengths; the schema is recorded per row, so queries keep
 * working across the upgrade and old rows are never rewritten.
 */
export function decodeEvent(ev: { id: string; ledger: number; ledgerClosedAt: string; txHash: string; contractId: string; topic: unknown[]; value: unknown }): IndexedEvent {
  const [name, sub] = ev.topic as [string, unknown];
  const v = Array.isArray(ev.value) ? (ev.value as unknown[]) : [ev.value];
  const base = {
    id: ev.id, contract_id: ev.contractId, ledger: ev.ledger, closed_at: ev.ledgerClosedAt, tx_hash: ev.txHash,
    station: null as string | null, day: null as number | null, rain_dmm: null as number | null, dry_streak: null as number | null,
  };
  const json = JSON.stringify(ev.value, (_k, x) => (typeof x === "bigint" ? x.toString() : x instanceof Uint8Array ? Buffer.from(x).toString("hex") : x));
  switch (name) {
    case "reading":
      if (v.length === 2) return { ...base, type: "reading", station: String(sub), day: Number(v[0]), rain_dmm: Number(v[1]), schema: 1, payload: json };
      if (v.length === 3) return { ...base, type: "reading", station: String(sub), day: Number(v[0]), rain_dmm: Number(v[1]), dry_streak: Number(v[2]), schema: 2, payload: json };
      break;
    case "drought":
      return { ...base, type: "drought", station: String(sub), day: Number(v[0]), dry_streak: Number(v[1]), schema: 2, payload: json };
    case "upgrading":
      return { ...base, type: "upgrading", schema: 1, payload: json };
    case "reporter_set":
      return { ...base, type: "reporter_set", schema: 1, payload: json };
  }
  return { ...base, type: String(name ?? "unknown"), schema: 0, payload: json };
}

type Deps = { chain: Chain; store: Store; bus: Bus; contractIds: () => string[]; startLedger: () => Promise<number> };

/** Follows the contract's events into SQLite, resuming from a stored cursor. */
export class Indexer {
  readonly d: Deps;
  #timer?: NodeJS.Timeout;
  #running = false;
  latestLedger = 0;

  constructor(d: Deps) {
    this.d = d;
  }

  start(everyMs: number) {
    const run = async () => {
      if (this.#running) return;
      this.#running = true;
      try {
        await this.tick();
      } catch (e) {
        this.d.bus.log("warn", `indexer tick failed, will resume from the saved cursor`, { error: (e as Error).message });
      } finally {
        this.#running = false;
      }
    };
    void run();
    this.#timer = setInterval(run, everyMs);
  }

  stop() {
    clearInterval(this.#timer);
  }

  async tick() {
    const { store, chain, bus } = this.d;
    const ids = this.d.contractIds();
    const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds: ids.slice(0, 5) }];
    for (let page = 0; page < 20; page++) {
      const cursor = store.getKv("events.cursor");
      const req: rpc.Api.GetEventsRequest = cursor ? { filters, cursor, limit: 200 } : { filters, startLedger: await this.d.startLedger(), limit: 200 };
      let res: rpc.Api.GetEventsResponse;
      try {
        res = await chain.getEvents(req);
      } catch (e) {
        if (cursor && /cursor|startLedger|ledger range/i.test((e as Error).message)) {
          bus.log("warn", "saved event cursor is outside the RPC retention window; restarting the scan");
          store.setKv("events.cursor", "");
          continue;
        }
        throw e;
      }
      for (const ev of res.events) {
        const decoded = decodeEvent({
          id: ev.id, ledger: ev.ledger, ledgerClosedAt: ev.ledgerClosedAt, txHash: ev.txHash,
          contractId: ev.contractId?.contractId() ?? "",
          topic: ev.topic.map((t) => scValToNative(t)),
          value: scValToNative(ev.value),
        });
        if (store.addEvent(decoded)) {
          const p = decoded.type === "upgrading" ? (JSON.parse(decoded.payload) as [number, string]) : null;
          bus.emitSignal("indexed", {
            id: decoded.id, type: decoded.type, station: decoded.station, day: decoded.day, rain_dmm: decoded.rain_dmm,
            dry_streak: decoded.dry_streak, schema: decoded.schema, ledger: decoded.ledger, txHash: decoded.tx_hash,
            contractId: decoded.contract_id, ...(p ? { from_release: p[0], new_wasm_hash: p[1] } : {}),
          });
        }
      }
      if (res.cursor) store.setKv("events.cursor", res.cursor);
      this.latestLedger = res.latestLedger;
      const lastSeen = res.events.at(-1)?.ledger ?? res.latestLedger;
      bus.emitSignal("metrics", { lagLedgers: Math.max(0, res.latestLedger - lastSeen), eventsIndexed: store.eventCount() });
      if (res.events.length < 200) break;
    }
  }
}
