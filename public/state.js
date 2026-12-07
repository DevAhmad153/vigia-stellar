// The one reducer behind vigia's observable state. The server runs it to keep a
// snapshot for /api/state and new SSE clients; the dashboard runs the same code
// on the live stream, or on a recorded session for replay.

/**
 * @typedef {"boot"|"artifact"|"chain"|"stations"|"job"|"indexed"|"retry"|"breaker"|"chaos"|"lifecycle"|"metrics"|"log"} SignalType
 * @typedef {{ type: SignalType, at: number, data: any }} Signal
 */

const KEEP = { lifecycle: 40, events: 80, retries: 40, logs: 120 };

export function createState() {
  return {
    now: 0,
    process: { pid: 0, bootAt: 0, boots: 0 },
    contract: {
      name: "", network: "", contractId: "", wasmHash: "", deployedAt: "", history: [],
      chainWasmHash: "", release: 0, sync: "unknown", ledger: 0,
    },
    stations: /** @type {Record<string, any>} */ ({}),
    stationOrder: /** @type {string[]} */ ([]),
    jobs: /** @type {Record<string, any>} */ ({}),
    jobOrder: /** @type {string[]} */ ([]),
    events: /** @type {any[]} */ ([]),
    retries: /** @type {any[]} */ ([]),
    lifecycle: /** @type {any[]} */ ([]),
    logs: /** @type {any[]} */ ([]),
    breaker: "closed",
    chaos: { rpcFailRate: 0 },
    metrics: {
      confirmed: 0, duplicates: 0, retries: 0, deadLetters: 0, rpcErrors: 0,
      eventsIndexed: 0, lagLedgers: 0, reconciled: 0,
    },
  };
}

/** @param {ReturnType<typeof createState>} s @param {Signal} sig */
export function reduce(s, sig) {
  const d = sig.data || {};
  s.now = sig.at;
  switch (sig.type) {
    case "boot":
      s.process = { pid: d.pid, bootAt: sig.at, boots: s.process.boots + 1 };
      Object.assign(s.contract, { name: d.contractName, network: d.network });
      push(s.lifecycle, { at: sig.at, kind: "boot", title: s.process.boots > 1 ? "Service restarted" : "Service started", detail: `pid ${d.pid}` }, KEEP.lifecycle);
      break;
    case "artifact": {
      const before = s.contract.contractId;
      Object.assign(s.contract, {
        contractId: d.contractId, wasmHash: d.wasmHash, deployedAt: d.deployedAt, history: d.history || [],
      });
      if (d.change) push(s.lifecycle, { at: sig.at, kind: d.change.kind, title: d.change.title, detail: d.change.detail }, KEEP.lifecycle);
      else if (!before) push(s.lifecycle, { at: sig.at, kind: "resolve", title: "Contract resolved from deployment artifacts", detail: d.contractId }, KEEP.lifecycle);
      break;
    }
    case "chain":
      Object.assign(s.contract, { chainWasmHash: d.wasmHash, release: d.release, sync: d.sync, ledger: d.ledger ?? s.contract.ledger });
      if (d.lag !== undefined) s.metrics.lagLedgers = d.lag;
      break;
    case "stations":
      for (const st of d.list) {
        if (!s.stations[st.id]) { s.stationOrder.push(st.id); s.stations[st.id] = { ...st, series: {}, latestDay: 0, latestRain: null, dryStreak: null, drought: false }; }
      }
      break;
    case "job": {
      const prev = s.jobs[d.key];
      if (!prev) s.jobOrder.push(d.key);
      s.jobs[d.key] = { ...(prev || {}), ...d, changedAt: sig.at, firstAt: prev ? prev.firstAt : sig.at };
      if (d.state === "confirmed" && prev?.state !== "confirmed") {
        if (d.outcome === "duplicate") s.metrics.duplicates++; else s.metrics.confirmed++;
      }
      if (d.state === "dead" && prev?.state !== "dead") s.metrics.deadLetters++;
      if (d.reconciled) s.metrics.reconciled++;
      if (s.jobOrder.length > 400) { const k = s.jobOrder.shift(); if (k) delete s.jobs[k]; }
      break;
    }
    case "indexed": {
      push(s.events, { ...d, at: sig.at }, KEEP.events, true);
      s.metrics.eventsIndexed++;
      const st = s.stations[d.station];
      if (st && (d.type === "reading" || d.type === "drought")) {
        if (d.type === "reading") {
          st.series[d.day] = d.rain_dmm;
          if (d.day >= st.latestDay) { st.latestDay = d.day; st.latestRain = d.rain_dmm; if (d.dry_streak !== undefined && d.dry_streak !== null) st.dryStreak = d.dry_streak; }
        }
        if (d.type === "drought") { st.drought = true; st.dryStreak = d.dry_streak; st.droughtAt = sig.at; }
      }
      if (d.type === "upgrading") push(s.lifecycle, { at: sig.at, kind: "upgrade-event", title: "Contract emitted `upgrading`", detail: `from release ${d.from_release} → wasm ${String(d.new_wasm_hash).slice(0, 10)}…` }, KEEP.lifecycle);
      break;
    }
    case "retry":
      push(s.retries, { ...d, at: sig.at }, KEEP.retries, true);
      s.metrics.retries++;
      if (d.kind === "transient") s.metrics.rpcErrors++;
      break;
    case "breaker":
      s.breaker = d.state;
      push(s.lifecycle, { at: sig.at, kind: "breaker", title: `Circuit breaker ${d.state}`, detail: d.state === "open" ? "RPC paused, probing shortly" : "RPC traffic flowing" }, KEEP.lifecycle);
      break;
    case "chaos":
      s.chaos = { rpcFailRate: d.rpcFailRate };
      push(s.lifecycle, { at: sig.at, kind: "chaos", title: d.rpcFailRate ? `Chaos on: ${Math.round(d.rpcFailRate * 100)}% of RPC calls fail` : "Chaos off", detail: "fault injection proxy" }, KEEP.lifecycle);
      break;
    case "lifecycle":
      push(s.lifecycle, { at: sig.at, kind: d.kind, title: d.title, detail: d.detail }, KEEP.lifecycle);
      break;
    case "metrics":
      Object.assign(s.metrics, d);
      break;
    case "log":
      push(s.logs, { at: sig.at, level: d.level, msg: d.msg }, KEEP.logs, true);
      break;
  }
  return s;
}

function push(arr, item, max, front = false) {
  if (front) { arr.unshift(item); if (arr.length > max) arr.pop(); }
  else { arr.push(item); if (arr.length > max) arr.shift(); }
}

export const DAY_MS = 86_400_000;
export const dayToDate = (day) => new Date(day * DAY_MS).toISOString().slice(0, 10);
