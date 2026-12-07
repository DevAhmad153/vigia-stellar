# Failure evidence

Everything here comes from one recorded run of `npm run scenario` against Stellar testnet on 2026-12-07 (UTC). The raw sources are in the repository:

- [`media/scenario.log`](../media/scenario.log): what the scenario driver did, with timestamps.
- [`media/session.jsonl`](../media/session.jsonl): 852 signals from the service itself: jobs, retries, breaker, lifecycle and indexed events.
- [`media/api/`](../media/api/): API responses captured at the end of the run.
- [`media/vigia-demo.mp4`](../media/vigia-demo.mp4): the same session replayed on the dashboard, narrated.

## 1. RPC failures: 59 retries, no lost writes

The scenario routed all RPC traffic through vigia's chaos proxy ([`src/chaos.ts`](../src/chaos.ts)) and raised the failure rate in two steps:

```text
01:32:14.597Z scenario: chaos on, 45% of RPC requests fail (503 / connection reset / 429)
01:32:44.620Z scenario: chaos up to 85% for 15 s to trip the circuit breaker
01:32:59.633Z scenario: chaos off
```

The proxy chose a failure for each request: 40% returned HTTP 503, 30% destroyed the socket mid-request, and the rest returned 429.

- 59 `retry` signals are in `session.jsonl`. Each carries the RPC operation (`getLatestLedger`, `simulate`, `getLedgerEntries`, `sendTransaction`, `getTransaction` and others), the error code, the attempt number and the backoff delay.
- The circuit breaker changed state 6 times: `open`, then `half-open`, then `closed`, more than once. While it was open, calls failed fast with `breaker-open` instead of hitting the node.
- No job was lost or written twice. Every reading that was queued before the chaos phase ended up `confirmed`.

## 2. `kill -9` with a transaction in flight

The driver watched vigia's stdout for the first log line with `"sent":true`. That line is written immediately after `sendTransaction` returns, so at that point the transaction had been submitted but not yet confirmed. The driver then killed the process without warning:

```text
01:33:14.647Z scenario: waiting for a transaction to be in flight, then killing the process (no shutdown hook runs)
01:33:15.285Z scenario: killed pid 22912 with paulo_afonso:20784 in flight
01:33:19.290Z scenario: restarting vigia on the same database
01:33:24.929Z scenario: service is back
```

The restarted process (pid 12768) found the job in state `submitted` with its saved hash and `max_time`:

```json
{"type":"lifecycle","data":{"kind":"reconcile","title":"Reconciling 1 in-flight transaction","detail":"looked up by hash, never re-sent blindly"}}
{"type":"lifecycle","data":{"kind":"reconciled","title":"paulo_afonso:20784 was already confirmed in ledger 6116710","detail":"tx 72fb97bc05… found by hash; nothing re-sent"}}
```

The transaction is `72fb97bc0516b5e2186554b1948c50799fd810bb96f0dd2500769c111a0ea1ba`, confirmed in ledger 6116710. Only one write happened, even though the process died between sending and learning the result.

If the transaction had expired instead, `getTransaction` would have returned `NOT_FOUND` past `max_time`, and the job would have been requeued. The keeper tests cover that path (`test/keeper.test.ts`).

## 3. Inputs the contract must refuse

```text
01:33:44.933Z scenario: operator submits two readings the contract must refuse
01:33:44.937Z   conflicting value for campina_grande:20785: 14 on chain, sending 69
01:33:44.949Z   implausible value: campina_grande day 20755 = 999.9 mm
```

The two readings failed in different places, and both ended as dead letters ([`media/api/dead.json`](../media/api/dead.json)):

| Job | Where it was stopped | `outcome` | Attempts |
|---|---|---|---|
| `campina_grande:20785` (69 dmm) | The keeper's read-before-write saw 14 on-chain, so no transaction was sent | `ConflictingReading` | 1 |
| `campina_grande:20755` (9999 dmm) | The contract refused it during simulation: `Error(Contract, #2)` | `ReadingTooLarge` | 1 |

Both are permanent errors, so each made exactly one attempt and was never retried.

## 4. Upgrade drift, detected and resolved

```text
session 2:58.1  chain check: on-chain WASM f32eefc4… ≠ artifact a9dd478d…   → sync = drift
session 2:58.4  caatinga.artifacts.json rewritten by the deploy tool → watcher: upgrade  → sync = in-sync
session 2:59.8  indexer: upgrading event, ledger 6116722, tx f87dedf2d31331986ed9fa46d3d6c261618976cdd7ca6a8107436ce2e7d0c38f
```

The drift lasted about 0.3 s, because the upgrade transaction confirmed just before the deploy tool rewrote the file. vigia saw it from the chain side first, and during that gap `/api/health` returned 503.

## 5. End state

`GET /api/health` at the end of the run ([`media/api/health.json`](../media/api/health.json)):

```json
{ "status": "ok", "contract": { "release": 2, "sync": "in-sync" }, "breaker": "closed",
  "lagLedgers": 0, "queue": { "confirmed": 83, "dead": 2 } }
```

`GET /api/metrics` reported `vigia_retries_total 0`. Counters are per process, and the second process (after the kill) saw no injected failures. The 59 retries belong to the first process and are recorded in `session.jsonl`.
