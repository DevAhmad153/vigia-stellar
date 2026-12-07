import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type JobState = "queued" | "retry_wait" | "submitted" | "confirmed" | "dead";

export type Job = {
  key: string; // idempotency key: `${station}:${day}`
  station: string;
  day: number;
  rain_dmm: number;
  state: JobState;
  attempts: number;
  next_at: number;
  tx_hash: string | null;
  max_time: number | null;
  contract_id: string | null;
  outcome: string | null; // recorded | duplicate | <error code>
  last_error: string | null;
  ledger: number | null;
  created_at: number;
  updated_at: number;
};

export type IndexedEvent = {
  id: string;
  contract_id: string;
  ledger: number;
  closed_at: string;
  tx_hash: string;
  type: string;
  station: string | null;
  day: number | null;
  rain_dmm: number | null;
  dry_streak: number | null;
  schema: number;
  payload: string;
};

/**
 * SQLite (node:sqlite, no native addon) holds the work queue, the event index
 * and small key/value state. Every write that matters for correctness is a
 * single statement, so a crash leaves either the old row or the new one.
 */
export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS jobs (
        key TEXT PRIMARY KEY, station TEXT NOT NULL, day INTEGER NOT NULL, rain_dmm INTEGER NOT NULL,
        state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
        tx_hash TEXT, max_time INTEGER, contract_id TEXT, outcome TEXT, last_error TEXT, ledger INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS jobs_ready ON jobs(state, next_at);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, contract_id TEXT NOT NULL, ledger INTEGER NOT NULL, closed_at TEXT NOT NULL,
        tx_hash TEXT NOT NULL, type TEXT NOT NULL, station TEXT, day INTEGER, rain_dmm INTEGER,
        dry_streak INTEGER, schema INTEGER NOT NULL, payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_station ON events(station, day);
      CREATE INDEX IF NOT EXISTS events_type ON events(type, ledger);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  close() {
    this.db.close();
  }

  // ----------------------------------------------------------------- jobs

  /** Enqueue a reading. Idempotent: an existing key is left alone and `false` is returned. */
  enqueue(station: string, day: number, rain_dmm: number, now = Date.now()): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO jobs (key, station, day, rain_dmm, state, attempts, next_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', 0, 0, ?, ?)`,
      )
      .run(`${station}:${day}`, station, day, rain_dmm, now, now);
    return r.changes === 1;
  }

  get(key: string): Job | undefined {
    return this.db.prepare(`SELECT * FROM jobs WHERE key = ?`).get(key) as Job | undefined;
  }

  /** Oldest day first, so per-station streaks are computed in order on-chain. */
  nextReady(now = Date.now()): Job | undefined {
    return this.db
      .prepare(`SELECT * FROM jobs WHERE state IN ('queued','retry_wait') AND next_at <= ? ORDER BY day, station LIMIT 1`)
      .get(now) as Job | undefined;
  }

  inFlight(): Job[] {
    return this.db.prepare(`SELECT * FROM jobs WHERE state = 'submitted' ORDER BY updated_at`).all() as Job[];
  }

  update(key: string, patch: Partial<Job>, now = Date.now()): Job {
    const fields = Object.keys(patch);
    const sets = fields.map((f) => `${f} = ?`).join(", ");
    const values = fields.map((f) => (patch as Record<string, unknown>)[f] as string | number | null);
    this.db.prepare(`UPDATE jobs SET ${sets}, updated_at = ? WHERE key = ?`).run(...values, now, key);
    return this.get(key)!;
  }

  jobs(filter: { state?: string; limit?: number } = {}): Job[] {
    const limit = Math.min(filter.limit ?? 100, 1000);
    if (filter.state) return this.db.prepare(`SELECT * FROM jobs WHERE state = ? ORDER BY updated_at DESC LIMIT ?`).all(filter.state, limit) as Job[];
    return this.db.prepare(`SELECT * FROM jobs ORDER BY updated_at DESC LIMIT ?`).all(limit) as Job[];
  }

  jobCounts(): Record<string, number> {
    const rows = this.db.prepare(`SELECT state, COUNT(*) AS n FROM jobs GROUP BY state`).all() as { state: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.state, r.n]));
  }

  // --------------------------------------------------------------- events

  /** Insert an indexed event. Idempotent on the RPC event id, so re-scanning a range is harmless. */
  addEvent(e: IndexedEvent): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO events (id, contract_id, ledger, closed_at, tx_hash, type, station, day, rain_dmm, dry_streak, schema, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(e.id, e.contract_id, e.ledger, e.closed_at, e.tx_hash, e.type, e.station, e.day, e.rain_dmm, e.dry_streak, e.schema, e.payload);
    return r.changes === 1;
  }

  events(filter: { type?: string; station?: string; contractId?: string; limit?: number; before?: number } = {}): IndexedEvent[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (filter.type) (where.push("type = ?"), args.push(filter.type));
    if (filter.station) (where.push("station = ?"), args.push(filter.station));
    if (filter.contractId) (where.push("contract_id = ?"), args.push(filter.contractId));
    if (filter.before) (where.push("ledger < ?"), args.push(filter.before));
    const sql = `SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ledger DESC, id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, Math.min(filter.limit ?? 50, 500)) as IndexedEvent[];
  }

  readings(station: string, from = 0, to = 2 ** 31): IndexedEvent[] {
    return this.db
      .prepare(`SELECT * FROM events WHERE type = 'reading' AND station = ? AND day BETWEEN ? AND ? ORDER BY day`)
      .all(station, from, to) as IndexedEvent[];
  }

  stationSummaries(): { station: string; readings: number; latest_day: number; latest_rain: number; dry_streak: number | null; droughts: number }[] {
    return this.db
      .prepare(
        `SELECT r.station,
                COUNT(*) AS readings,
                MAX(r.day) AS latest_day,
                (SELECT rain_dmm FROM events x WHERE x.type='reading' AND x.station=r.station ORDER BY day DESC LIMIT 1) AS latest_rain,
                (SELECT dry_streak FROM events x WHERE x.type='reading' AND x.station=r.station AND x.dry_streak IS NOT NULL ORDER BY day DESC LIMIT 1) AS dry_streak,
                (SELECT COUNT(*) FROM events d WHERE d.type='drought' AND d.station=r.station) AS droughts
           FROM events r WHERE r.type='reading' GROUP BY r.station ORDER BY r.station`,
      )
      .all() as never;
  }

  eventCount(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM events`).get() as { n: number }).n;
  }

  // ------------------------------------------------------------------- kv

  getKv(key: string): string | undefined {
    return (this.db.prepare(`SELECT value FROM kv WHERE key = ?`).get(key) as { value: string } | undefined)?.value;
  }

  setKv(key: string, value: string) {
    this.db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
  }
}
