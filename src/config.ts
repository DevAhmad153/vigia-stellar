import { resolve } from "node:path";

/** Everything vigia reads from the environment, in one place. No contract IDs: those come from Caatinga artifacts. */
export type Config = {
  projectDir: string;
  network: string;
  contractName: string;
  port: number;
  host: string;
  dbPath: string;
  reporterSecret?: string;
  reporterIdentity?: string;
  adminToken?: string;
  backfillDays: number;
  weatherEveryMs: number;
  indexEveryMs: number;
  chainCheckEveryMs: number;
  workerIdleMs: number;
  maxAttempts: number;
  txTimeoutSec: number;
  chaosRpcFailRate: number;
  crashAfterSend: boolean;
  recordPath?: string;
};

const num = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const projectDir = resolve(env.VIGIA_PROJECT_DIR ?? process.cwd());
  const cfg: Config = {
    projectDir,
    network: env.VIGIA_NETWORK ?? "testnet",
    contractName: env.VIGIA_CONTRACT ?? "oracle",
    port: num(env.PORT, 8787),
    host: env.HOST ?? "127.0.0.1",
    dbPath: resolve(projectDir, env.VIGIA_DB ?? "data/vigia.db"),
    reporterSecret: env.VIGIA_REPORTER_SECRET || undefined,
    reporterIdentity: env.VIGIA_REPORTER_IDENTITY || (env.VIGIA_REPORTER_SECRET ? undefined : "vigia-reporter"),
    adminToken: env.VIGIA_ADMIN_TOKEN || undefined,
    backfillDays: num(env.VIGIA_BACKFILL_DAYS, 7),
    weatherEveryMs: num(env.VIGIA_WEATHER_EVERY_MS, 15 * 60_000),
    indexEveryMs: num(env.VIGIA_INDEX_EVERY_MS, 4_000),
    chainCheckEveryMs: num(env.VIGIA_CHAIN_CHECK_EVERY_MS, 10_000),
    workerIdleMs: num(env.VIGIA_WORKER_IDLE_MS, 1_500),
    maxAttempts: num(env.VIGIA_MAX_ATTEMPTS, 8),
    txTimeoutSec: num(env.VIGIA_TX_TIMEOUT_SEC, 45),
    chaosRpcFailRate: num(env.VIGIA_CHAOS_RPC_FAIL_RATE, 0),
    crashAfterSend: env.VIGIA_CRASH_AFTER_SEND === "1",
    recordPath: env.VIGIA_RECORD ? resolve(projectDir, env.VIGIA_RECORD) : undefined,
  };
  if (!(cfg.chaosRpcFailRate >= 0 && cfg.chaosRpcFailRate < 1)) throw new Error("VIGIA_CHAOS_RPC_FAIL_RATE must be in [0, 1)");
  if (cfg.backfillDays < 1 || cfg.backfillDays > 90) throw new Error("VIGIA_BACKFILL_DAYS must be 1..90");
  return cfg;
}
