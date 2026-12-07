/** Failure classification, backoff and a circuit breaker. Pure logic, unit-tested. */

export type FailureKind =
  | "transient" // network blip, 5xx, 429, timeout: retry with backoff
  | "bad-seq" // our sequence number is stale: refresh and retry immediately
  | "fee" // fee too low: bump and retry
  | "permanent" // the contract or network refused the request on its merits: never retry
  | "unknown"; // unrecognised: retry a bounded number of times

export class ClassifiedError extends Error {
  kind: FailureKind;
  code?: string;
  constructor(kind: FailureKind, message: string, code?: string) {
    super(message);
    this.kind = kind;
    this.code = code;
  }
}

/** Contract error codes from contracts/oracle/src/lib.rs. All of them are decisions, not glitches. */
export const ORACLE_ERRORS: Record<number, string> = {
  1: "ConflictingReading",
  2: "ReadingTooLarge",
  3: "TooManyStations",
  4: "InvalidDay",
};

export function classify(err: unknown): ClassifiedError {
  if (err instanceof ClassifiedError) return err;
  const e = err as { message?: string; code?: string; response?: { status?: number }; status?: number };
  const msg = String(e?.message ?? err);
  const status = e?.response?.status ?? e?.status;

  const contract = /Error\(Contract, #(\d+)\)/.exec(msg);
  if (contract) {
    const n = Number(contract[1]);
    return new ClassifiedError("permanent", ORACLE_ERRORS[n] ?? `ContractError#${n}`, ORACLE_ERRORS[n] ?? `ContractError#${n}`);
  }
  if (/txBadSeq/.test(msg)) return new ClassifiedError("bad-seq", "sequence number out of date", "txBadSeq");
  if (/txInsufficientFee|resourceFee|insufficient fee/i.test(msg)) return new ClassifiedError("fee", "fee too low", "txInsufficientFee");
  if (/txBadAuth|Error\(Auth|InvalidAction|not authorized/i.test(msg)) return new ClassifiedError("permanent", "authorization refused", "auth");
  if (status === 429 || (status !== undefined && status >= 500)) return new ClassifiedError("transient", `RPC HTTP ${status}`, `http${status}`);
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|network|timeout|aborted|fetch failed|TRY_AGAIN_LATER|503|502|504/i.test(msg + (e?.code ?? "")))
    return new ClassifiedError("transient", msg.slice(0, 160), e?.code ?? "network");
  return new ClassifiedError("unknown", msg.slice(0, 160), e?.code);
}

/** Exponential backoff with full jitter (AWS architecture blog), capped. */
export function backoffMs(attempt: number, baseMs = 800, capMs = 30_000, rand: () => number = Math.random): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + (rand() * ceiling) / 2);
}

export type BreakerState = "closed" | "open" | "half-open";

/** Stops hammering a failing dependency: opens after `threshold` consecutive failures, probes after `coolMs`. */
export class CircuitBreaker {
  state: BreakerState = "closed";
  failures = 0;
  openedAt = 0;
  readonly threshold: number;
  readonly coolMs: number;
  readonly now: () => number;
  onChange?: (s: BreakerState) => void;

  constructor(threshold = 5, coolMs = 15_000, now: () => number = Date.now) {
    this.threshold = threshold;
    this.coolMs = coolMs;
    this.now = now;
  }

  canPass(): boolean {
    if (this.state === "open" && this.now() - this.openedAt >= this.coolMs) this.#set("half-open");
    return this.state !== "open";
  }

  success() {
    this.failures = 0;
    if (this.state !== "closed") this.#set("closed");
  }

  failure() {
    this.failures++;
    if (this.state === "half-open" || this.failures >= this.threshold) {
      this.openedAt = this.now();
      this.#set("open");
    }
  }

  retryInMs(): number {
    return this.state === "open" ? Math.max(0, this.coolMs - (this.now() - this.openedAt)) : 0;
  }

  #set(s: BreakerState) {
    if (s === this.state) return;
    this.state = s;
    this.onChange?.(s);
  }
}

/**
 * Run `fn` with retries for transient failures. Permanent failures throw at once.
 * `onRetry` is told about each wait so it can be surfaced.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: {
    attempts?: number;
    breaker?: CircuitBreaker;
    onRetry?: (info: { attempt: number; delayMs: number; error: ClassifiedError }) => void;
    sleep?: (ms: number) => Promise<void>;
    rand?: () => number;
  } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 5;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    if (opts.breaker && !opts.breaker.canPass()) {
      const wait = opts.breaker.retryInMs();
      const error = new ClassifiedError("transient", `circuit open, retry in ${wait} ms`, "breaker-open");
      if (attempt >= attempts) throw error;
      opts.onRetry?.({ attempt, delayMs: wait, error });
      await sleep(wait);
      continue;
    }
    try {
      const out = await fn();
      opts.breaker?.success();
      return out;
    } catch (raw) {
      const error = classify(raw);
      if (error.kind === "transient" || error.kind === "unknown") opts.breaker?.failure();
      const retryable = error.kind !== "permanent";
      if (!retryable || attempt >= attempts) throw error;
      const delayMs = error.kind === "bad-seq" || error.kind === "fee" ? 0 : backoffMs(attempt, undefined, undefined, opts.rand);
      opts.onRetry?.({ attempt, delayMs, error });
      if (delayMs) await sleep(delayMs);
    }
  }
}
