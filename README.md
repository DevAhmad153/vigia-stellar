# vigia

**Zero-downtime Soroban oracle keeper, event indexer, and observability API on Stellar.**

`vigia` is a backend service and monitoring console for `oracle`, a rainfall oracle smart contract deployed on Stellar. On a continuous schedule, `vigia` ingests daily precipitation telemetry for six monitoring stations across Brazil's semi-arid Caatinga region from Open-Meteo, commits each verified reading on-chain exactly once, indexes every emitted contract event, and exposes real-time state over REST, Server-Sent Events (SSE), Prometheus metrics, and a built-in web dashboard.

`vigia` hardcodes no contract ID anywhere in its codebase. It resolves contract targets dynamically from deployment artifacts (`caatinga.artifacts.json`), watches the filesystem for artifact updates, and continuously polls the Stellar ledger to verify the exact WASM bytecode executing on-chain. When an in-place Soroban contract upgrade occurs on the network while writes are in flight, `vigia` detects the new WASM hash, transitions to the updated event schema automatically, and continues processing jobs without restarting or dropping transactions.

* **Repository:** [https://github.com/IamAdedo/vigia-stellar](https://github.com/vigia-stellar/vigia-stellar)

* **Walkthrough Video (2:48):** `media/vigia-demo.mp4`

* **Live Contract (Testnet):** `CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM`

* **Key Management & Security:** [`docs/KEY_MANAGEMENT.md`](docs/KEY_MANAGEMENT.md)

* **Fault-Tolerance & Chaos Audit:** [`docs/FAILURE_EVIDENCE.md`](docs/FAILURE_EVIDENCE.md)

* **Architecture & Build Notes:** [`docs/BUILD_NOTES.md`](docs/BUILD_NOTES.md)

## Contents

 1. [Operational Guarantees & Production Benchmarks](#1-operational-guarantees--production-benchmarks)

 2. [Quick Start](#2-quick-start)

 3. [System Architecture & Data Flow](#3-system-architecture--data-flow)

 4. [Smart Contract & Schema Releases](#4-smart-contract--schema-releases)

 5. [Dynamic Contract Resolution & Drift Detection](#5-dynamic-contract-resolution--drift-detection)

 6. [Zero-Downtime In-Place Upgrades](#6-zero-downtime-in-place-upgrades)

 7. [Reliability: Retries, Circuit Breaker & Crash Recovery](#7-reliability-retries-circuit-breaker--crash-recovery)

 8. [HTTP, SSE & Prometheus API Reference](#8-http-sse--prometheus-api-reference)

 9. [Operations Dashboard](#9-operations-dashboard)

10. [Configuration Reference](#10-configuration-reference)

11. [Deployment & Upgrade Lifecycle](#11-deployment--upgrade-lifecycle)

12. [Test Suite & Verification](#12-test-suite--verification)

13. [End-to-End Chaos & Recovery Verification](#13-end-to-end-chaos--recovery-verification)

14. [Project Structure](#14-project-structure)

15. [Known Constraints & Roadmap](#15-known-constraints--roadmap)

16. [FAQ](#16-faq)

## 1. Operational Guarantees & Production Benchmarks

Downstream applications, indexers, and agricultural analytics consumers rely on `vigia` for uninterrupted, conflict-free rainfall data. Every reliability guarantee below is backed by recorded telemetry (`media/scenario.log`, `media/session.jsonl`, `media/api/`):

| Capability | Production Behavior | Verified Telemetry | 
| ----- | ----- | ----- | 
| **Soroban Contract Execution** | Submits deterministic `report(station, day, rain_dmm)` invocations and indexes contract events continuously. | **83** readings committed on-chain; **85** contract events indexed cleanly. | 
| **Artifact-Driven Resolution** | Reads contract ID and expected WASM hash from `caatinga.artifacts.json` with zero hardcoded addresses. | `GET /api/contract` reports `"resolvedFrom": "caatinga.artifacts.json"`. | 
| **Hot In-Place Upgrades** | Detects on-chain WASM replacement, transitions event decoders from v1 to v2, and resumes writes with zero downtime. | On-chain WASM updated `a9dd478d…` → `f32eefc4…`; switched to Release 2 in **0.3 s** with zero restart. | 
| **RPC Fault Tolerance** | Absorbs upstream RPC outages (`503`, `429`, `ECONNRESET`) via adaptive backoff and circuit breaking. | **59** injected RPC failures (45% and 85% error bursts) recovered with zero dropped jobs. | 
| **Granular Retry Strategy** | Classifies errors into `transient`, `bad-seq`, `fee`, `permanent`, or `unknown` to avoid wasted gas or stalls. | Full-jitter exponential backoff up to `30 s`; immediate sequence/fee rebuilds. | 
| **Crash & SIGKILL Idempotency** | Persists signed transaction hashes to SQLite *before* network broadcast and reconciles on boot. | Process killed via `SIGKILL` mid-flight; restarted, located tx in ledger **6116710**, and skipped duplicate send. | 
| **Input Validation & Backstop** | Rejects conflicting historical rewrites and physically implausible readings at both keeper and contract layers. | Conflicting overwrite and `999.9 mm` anomaly rejected by contract and routed to dead-letter queue. | 
| **Strict Key Isolation** | Separates `admin` and `reporter` keys; refuses startup if configured identity lacks on-chain `reporter()` authority. | Zero secrets in repo; loaded exclusively via Stellar CLI keystore or `VIGIA_REPORTER_SECRET`. | 

## 2. Quick Start

### Prerequisites

* **Node.js 24+**: `vigia` executes TypeScript natively via Node's built-in type stripping (no compilation step required) and uses the native `node:sqlite` driver.

* **Stellar CLI**: Required for keystore management, contract inspection, and deployments.

* **Rust 1.96+** with `wasm32v1-none` target: Required only when compiling or upgrading the Soroban smart contract from source.

### Option A: Connect to the Live Testnet Deployment

```
git clone https://github.com/IamAdedo/vigia-stellar && cd vigia-stellar
npm install

# Generate and fund a testnet reporter keypair (skip if already configured)
stellar keys generate vigia-reporter --network testnet --fund

# Optional: customize environment defaults
cp .env.example .env

# Start the keeper, indexer, API server, and dashboard
npm start               # -> http://localhost:8787

```

**Startup Key Verification:**
If the configured signing key does not match the on-chain `reporter()` address stored in the contract, `vigia` aborts immediately before broadcasting any transaction:

```
refusing to start: key GXXXX… (stellar CLI identity "vigia-reporter") is not the contract's reporter GABKJ2V5…

```

### Option B: Deploy an Independent Instance

Run in Git Bash, macOS, or Linux (npm scripts use POSIX environment syntax):

```
# 1. Create separate admin and reporter identities
stellar keys generate vigia-admin    --network testnet --fund
stellar keys generate vigia-reporter --network testnet --fund

# 2. Set deployArgs.reporter in caatinga.config.ts to your reporter's G... public key

# 3. Build and deploy Release 1
npx ctg build oracle
npm run deploy:v1          # Deploys Release 1 and writes caatinga.artifacts.json

# 4. Launch vigia (resolves the new contract ID automatically)
npm start

# 5. Execute an in-place upgrade to Release 2 in a separate terminal
npm run upgrade:v2         # Upgrades WASM on-chain; vigia switches schemas live

```

### Option C: Run the Full Fault-Injection & Recovery Verification

```
npm run scenario           # Runs a ~5 min live testnet verification (chaos, SIGKILL, bad input, live upgrade)

```

> **Note:** `npm run scenario` exercises both `vigia-admin` and `vigia-reporter` identities and performs a live contract upgrade on the contract referenced in `caatinga.artifacts.json`. Execute this against your own deployment.

## 3. System Architecture & Data Flow

`vigia` is organized into focused, single-responsibility modules under `src/`:

| Module | Responsibility | 
| ----- | ----- | 
| `src/artifacts.ts` | Resolves contract metadata from `caatinga.artifacts.json`, computes diffs (`upgrade`, `redeploy`, `rollback`), and watches for file changes via `fs.watch` + a `5 s` fallback poll. Preserves the last valid snapshot if a partial write occurs. | 
| `src/chain.ts` | Soroban RPC client handling simulation, `prepareTransaction`, signing, submission, result polling, and direct ledger instance entry reads to inspect active on-chain WASM bytecode. | 
| `src/retry.ts` | Error classifier, full-jitter exponential backoff calculator, and 3-state circuit breaker (`closed`, `open`, `half-open`). | 
| `src/keeper.ts` | Durable SQLite-backed job queue (`station:day` primary key). Performs read-before-write checks, saves signed tx hashes before broadcast, and reconciles in-flight transactions on startup. | 
| `src/indexer.ts` | Cursor-based `getEvents` poller persisted in SQLite. Decodes both v1 and v2 event payloads and tracks every historical contract ID recorded in artifact history. | 
| `src/store.ts` | SQLite storage engine configured in WAL mode. Enforces idempotency at the schema level using composite primary keys for jobs and RPC event IDs. | 
| `src/weather.ts` | Open-Meteo ingestion client. Filters strictly for completed meteorological days (America/Fortaleza timezone) and converts millimeters to integer tenths of a millimeter (`dmm`). | 
| `src/keys.ts` | Loads signing credentials from `VIGIA_REPORTER_SECRET` or the local Stellar CLI keystore with strict redaction to prevent secret leakage in logs. | 
| `src/api.ts` | HTTP server exposing REST endpoints, SSE live streams, Prometheus metrics, bearer-authenticated admin controls, and the static dashboard. | 
| `src/bus.ts` & `public/state.js` | Shared deterministic state reducer powering server snapshots, real-time SSE clients, and deterministic session replays. | 
| `src/chaos.ts` | Configurable fault-injection HTTP proxy used to validate retry budgets and circuit-breaker transitions under degraded RPC conditions. | 

### End-to-End Reading Lifecycle

```
[Open-Meteo API]
       |  1. Fetch completed daily rainfall (Fortaleza time) -> convert mm to dmm (u32)
       v
[SQLite WAL Queue] (INSERT OR IGNORE on station:day)
       |  2. Simulate reading(station, day) on-chain (skip if identical; dead-letter if conflict)
       v
[Transaction Builder & Signer]
       |  3. Build, simulate fees, sign, and persist (state=submitted, tx_hash, max_time) BEFORE send
       v
[Soroban RPC] --(retries + circuit breaker)--> [Stellar Ledger]
       |                                             |
       |  4. Poll getTransaction(tx_hash)            |  5. Emit reading / drought / upgrading events
       v                                             v
[Job Confirmed]                               [Event Indexer] --> [REST / SSE / Dashboard / Metrics]

```

## 4. Smart Contract & Schema Releases

The Soroban smart contract (`contracts/oracle/src/lib.rs`) is built with `soroban-sdk 27`. Both releases compile from the same Rust codebase—Release 2 enables `--features v2`—and preserve identical persistent storage layouts so in-place upgrades retain all historical readings without migration.

| Feature / Interface | Release 1 (`default`) | Release 2 (`--features v2`) | 
| ----- | ----- | ----- | 
| `report(station, day, rain_dmm) -> bool` | Supported (returns `false` if identical reading exists) | Supported (identical signature & behavior) | 
| `reading`, `latest`, `stations`, `admin`, `reporter`, `release` | Supported | Supported | 
| `dry_streak(station) -> u32` | Not available | Supported (consecutive days `< 1.0 mm` / `10 dmm`) | 
| `reading` event payload | `[day, rain]` (2-element tuple) | `[day, rain, dry_streak]` (3-element tuple) | 
| `drought` event | Not emitted | Emitted when a station's `dry_streak` reaches `5` days | 
| `upgrade(wasm_hash)` | Admin-only; emits `upgrading(from_release, new_wasm_hash)` | Identical | 

### On-Chain Contract Guardrails

* **`ConflictingReading (#1)`**: Each `(station, day)` pair is immutable once written via `report()`. Attempting to submit a different rainfall value for an existing day is rejected on-chain so the automated keeper can never silently overwrite historical records.

* **`ReadingTooLarge (#2)`**: Rejects daily totals exceeding `500.0 mm` (`5000 dmm`) as sensor or upstream data anomalies.

* **`TooManyStations (#3)` & `InvalidDay (#4)`**: Enforces strict bounds on station registry size and epoch day ranges to prevent unbounded state growth.

* **Role Separation**: Only `reporter` can invoke `report()`, and only `admin` can invoke `upgrade()` or `set_reporter()`. Compromising the hot service key cannot alter contract bytecode or reassign roles.

* **Automatic TTL Extension**: Every state-mutating invocation extends the Time-To-Live (TTL) of instance and persistent storage entries to prevent archival expiration.

## 5. Dynamic Contract Resolution & Drift Detection

At startup, `vigia` reads deployment metadata from `caatinga.artifacts.json` rather than environment constants:

```
// src/artifacts.ts
const artifacts = await readArtifacts(projectDir);          // @caatinga/core
const entry = artifacts.networks[network].contracts["oracle"];
// Validated: contractId must be a valid C... strkey; wasmHash must be 64 hex chars

```

During runtime, `vigia` continuously reconciles three sources of truth:

1. **Filesystem Watcher (`fs.watch` + `5 s` poll)**: Detects local deployments, upgrades, or rollbacks within `~300 ms`. `diffArtifacts()` classifies transitions:

   * *Same `contractId` + new `wasmHash`*: In-place upgrade.

   * *New `contractId`*: Full redeployment; keeper and indexer retarget dynamically.

   * *History entry with `reason: "rollback"`*: Version rollback.

2. **Direct Ledger Inspection (`10 s` interval)**: Queries the contract's ledger instance entry directly via Soroban RPC to inspect the live WASM hash running on-chain. If an external operator upgrades the contract from another host before updating local artifacts, `vigia` flags `sync: "drift"` in `/api/health`, updates the dashboard status badge, and sets `vigia_artifact_in_sync 0`.

3. **Atomic Parse Protection**: If `caatinga.artifacts.json` is read mid-write and fails JSON validation, `vigia` logs a warning and retains the last valid artifact configuration in memory.

4. **Multi-Contract Event Continuity**: The indexer queries events across every `contractId` listed in the artifact's `history` array, ensuring redeployments never orphan historical events.

Committed artifact structure (`caatinga.artifacts.json`):

```
"oracle": {
  "contractId": "CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM",
  "wasmHash": "f32eefc4f84c93ed9f56f0cccd5e41c1e12031f1870c6c8ee0028f391931e51d",
  "upgradeStrategy": "in-place",
  "history": [
    {
      "wasmHash": "a9dd478d05673835075b75ef536d015d1c749caf87f9990f6cf3bdf42996d646",
      "reason": "upgrade",
      "upgradeType": "in-place",
      "supersededAt": "2026-12-07T01:34:20.289Z"
    }
  ]
}

```

## 6. Zero-Downtime In-Place Upgrades

Recorded timeline from a live testnet upgrade executed while `vigia` was actively backfilling and submitting transactions:

| Elapsed Time | System Event | 
| ----- | ----- | 
| `0:00.0` | `vigia` boots on Release 1, resolves `CA3JFL65…` from artifacts, and starts backfilling `14 days × 6 stations`. | 
| `2:40.0` | `npm run upgrade:v2` compiles Release 2 (`--features v2`), uploads WASM, and invokes `upgrade()` on-chain. | 
| `2:58.1` | On-chain ledger probe detects active WASM `f32eefc4…`. Lifecycle emits `"Network now runs release 2"` (`sync: drift`). | 
| `2:58.4` | Deployment CLI updates `caatinga.artifacts.json`; file watcher reconciles the upgrade and restores `sync: in-sync`. | 
| `2:59.8` | Event indexer ingests the contract's `upgrading` event (ledger `6116722`, tx `f87dedf2…`). | 
| `3:00.0+` | Subsequent `reading` events decode as schema v2 with `dry_streak` populated; queue drains uninterrupted. | 
| `5:21.0` | Session concludes: **83 confirmed**, **2 dead-lettered (invalid test inputs)**, **0 lost**. | 

### Why Upgrades Require Zero Restarts

* **ABI Stability**: `report(station, day, rain_dmm)` maintains an identical signature across releases.

* **Self-Describing Event Schemas**: The indexer inspects tuple arity on every `reading` event—2 elements decode as schema v1, 3 elements decode as schema v2—keeping historical and new events seamlessly queryable.

* **Chain-Driven Feature Activation**: `vigia` queries `release()` on-chain before enabling Release 2 capabilities (`dry_streak` tracking), preventing premature feature activation when artifacts lag behind chain state.

* **Ledger-Atomic Execution**: Soroban evaluates every in-flight transaction against the WASM bytecode active in the specific ledger in which it closes.

## 7. Reliability: Retries, Circuit Breaker & Crash Recovery

### Failure Classification (`src/retry.ts`)

| Category | Trigger Conditions | Keeper Action | 
| ----- | ----- | ----- | 
| `transient` | HTTP `429`, HTTP `5xx`, `ECONNRESET`, `ETIMEDOUT`, `TRY_AGAIN_LATER`, socket hang-up | Full-jitter exponential backoff: `min(30s, 800ms × 2ⁿ) × random()` | 
| `bad-seq` | `txBadSeq` | Immediate retry after refetching current account sequence number | 
| `fee` | `txInsufficientFee` | Immediate retry after re-simulating Soroban resource fees | 
| `permanent` | `Error(Contract, #1..#4)`, authorization failures | No retry; routed immediately to dead-letter queue with contract error code | 
| `unknown` | Unclassified RPC or transport errors | Retried up to `VIGIA_MAX_ATTEMPTS`, then routed to dead-letter queue | 

### Circuit Breaker

After **5 consecutive upstream failures**, the circuit breaker trips to `open`, failing fast (`code: breaker-open`) for **12 seconds** to avoid hammering degraded RPC infrastructure. After the cooldown window, a single probe request is permitted (`half-open`); a successful response closes the breaker, while a failure re-opens it.

### Three-Layer Idempotency & Crash Recovery

1. **Deterministic Job Keys**: Jobs are keyed by `station:day` and inserted via `INSERT OR IGNORE`. Overlapping weather polls or backfills never enqueue duplicate work.

2. **Read-Before-Write Simulation**: Prior to signing, the keeper simulates `reading(station, day)`. If the exact value is already stored on-chain, the job is marked confirmed without spending gas. If a conflicting value exists on-chain, the job is dead-lettered immediately.

3. **Write-Ahead Transaction Hash Persistence**: Once built and signed, the transaction hash and expiration ledger (`max_time`) are committed to SQLite (`state = submitted`) **before** `sendTransaction` is called. If the host loses power or receives `SIGKILL` mid-broadcast, `vigia` reconciles every `submitted` job on startup via `getTransaction(tx_hash)`:

   * `SUCCESS`: Marked confirmed with the exact ledger number.

   * `FAILED`: Classified and handled according to failure rules.

   * `NOT_FOUND` (past `max_time`): Transaction expired cleanly; requeued safely.

   * `NOT_FOUND` (within `max_time`): Continues polling until finality or expiration.

**Verified Crash Recovery Log (`media/scenario.log`):**

```
01:33:15.285Z scenario: killed pid 22912 with paulo_afonso:20784 in flight
01:33:19.290Z scenario: restarting vigia on the same database
lifecycle  Reconciling 1 in-flight transaction — looked up by hash, never re-sent blindly
lifecycle  paulo_afonso:20784 was already confirmed in ledger 6116710 — tx 72fb97bc05… found by hash; nothing re-sent

```

### Graceful Shutdown

On `SIGINT` or `SIGTERM`, `vigia` halts the artifact watcher and event indexer, allows any active transaction submission up to `20 s` to complete, flushes SQLite WAL checkpoints, and exits cleanly.

## 8. HTTP, SSE & Prometheus API Reference

Default base URL: `http://localhost:8787`. All endpoints return `application/json` unless noted.

| Method & Endpoint | Description | 
| ----- | ----- | 
| `GET /api/health` | Returns `200` when RPC is reachable, circuit breaker is closed, and local artifacts match on-chain WASM; returns `503` otherwise. Includes uptime, contract release, sync status, lag, and queue counts. | 
| `GET /api/contract` | Returns resolved contract metadata (`resolvedFrom`, `contractId`, `release`, `wasmHash`, `chainWasmHash`, `sync`, enabled features, and `history`). | 
| `GET /api/state` | Returns the complete application state snapshot consumed by the dashboard. | 
| `GET /api/stations` | Lists all six Caatinga monitoring stations with latest rainfall reading, active dry streak, and drought status. | 
| `GET /api/stations/:id/readings` | Returns confirmed historical readings for a single station, ordered newest first. | 
| `GET /api/events` | Paginated event feed supporting `?type=&station=&contract=&limit=&before=` filters across `reading`, `drought`, `upgrading`, and `reporter_set` events. | 
| `GET /api/jobs` | Inspects keeper queue entries filtered by `?state=&limit=` (`queued`, `submitted`, `retry_wait`, `confirmed`, `dead`). | 
| `GET /api/metrics` | Prometheus text exposition format (`vigia_jobs{state}`, `vigia_retries_total`, `vigia_rpc_errors_total`, `vigia_dead_letters_total`, `vigia_events_indexed`, `vigia_index_lag_ledgers`, `vigia_contract_release`, `vigia_breaker_open`, `vigia_artifact_in_sync`). | 
| `GET /api/stream` | Server-Sent Events (`text/event-stream`) emitting an initial state snapshot followed by real-time lifecycle, job, and event updates. | 
| `POST /api/admin/chaos` | Configures fault-injection failure rate (`{"rate": 0.45}`). Requires Bearer auth. | 
| `POST /api/admin/readings` | Enqueues a manual station reading (`{"station", "day", "rain_dmm"}`). Requires Bearer auth. | 
| `POST /api/admin/pause` | Pauses or resumes keeper job execution (`{"paused": true}`). Requires Bearer auth. | 

> **Admin Authentication:** `/api/admin/*` endpoints require `Authorization: Bearer $VIGIA_ADMIN_TOKEN` (verified using constant-time comparison). When `VIGIA_ADMIN_TOKEN` is unset, all admin routes return `403 Forbidden`. Captured API payloads are available in `media/api/`.

## 9. Operations Dashboard

Available at `http://localhost:8787`, the web console is self-contained with locally bundled variable fonts (`@fontsource-variable` for Bricolage Grotesque, Inter, and JetBrains Mono) and zero external CDN dependencies.

* **Top Telemetry Bar**: Displays active Stellar network, resolved contract ID, running contract release (`v1` / `v2`), artifact-to-chain sync indicator, circuit breaker state, service uptime, and latest indexed ledger.

* **`[01] Stations`**: Live rainfall readings, 14-day precipitation bar charts (highlighting dry days in amber), and active dry-streak counters.

* **`[02] Keeper Queue`**: Real-time job counters by state and live job transition feed.

* **`[03] Contract Lifecycle`**: Chronological audit log of artifact resolutions, in-place upgrades, drift alerts, breaker transitions, and crash reconciliations.

* **`[04] Failure Handling`**: Active error rates, breaker state, and recent retry attempts with computed jitter delays.

* **`[05] Indexed Events`**: Live decoded contract event stream tagged by schema version (`v1` or `v2`).

* **Deterministic Session Replay**: Opening `/?replay=/replay/session.jsonl` feeds recorded event logs through the exact same state reducer (`public/state.js`) to inspect past incidents or upgrades frame by frame.

## 10. Configuration Reference

All settings are configurable via environment variables (see `.env.example`):

| Variable | Default | Description | 
| ----- | ----- | ----- | 
| `VIGIA_NETWORK` | `testnet` | Target Stellar network key in `caatinga.config.ts` and `caatinga.artifacts.json`. | 
| `VIGIA_CONTRACT` | `oracle` | Contract identifier key within the deployment artifacts file. | 
| `VIGIA_REPORTER_IDENTITY` | `vigia-reporter` | Stellar CLI keystore identity used to sign `report()` transactions. | 
| `VIGIA_REPORTER_SECRET` | — | Raw `S…` secret key override for secret managers (takes precedence over CLI identity). | 
| `VIGIA_ADMIN_TOKEN` | — | Bearer token enabling `/api/admin/*` routes. Disabled when unset. | 
| `PORT` / `HOST` | `8787` / `127.0.0.1` | HTTP server bind port and interface. | 
| `VIGIA_DB` | `data/vigia.db` | Path to the SQLite database file. | 
| `VIGIA_BACKFILL_DAYS` | `7` | Number of historical days to backfill on initial startup. | 
| `VIGIA_WEATHER_EVERY_MS` | `900000` | Polling interval (`15 min`) for fetching Open-Meteo telemetry. | 
| `VIGIA_MAX_ATTEMPTS` | `8` | Maximum retry attempts before moving a failing job to the dead-letter queue. | 
| `VIGIA_TX_TIMEOUT_SEC` | `45` | Transaction time-bounds validity window (`max_time`). | 
| `VIGIA_INDEX_EVERY_MS` | `4000` | Polling interval (`4 s`) for Soroban event indexing. | 
| `VIGIA_CHAIN_CHECK_EVERY_MS` | `10000` | Interval (`10 s`) for verifying live on-chain WASM bytecode against local artifacts. | 
| `VIGIA_CHAOS_RPC_FAIL_RATE` | `0` | Initial RPC fault-injection rate (`0.0`–`1.0`) for resilience testing. | 
| `VIGIA_RECORD` | — | Optional file path to append JSONL telemetry frames for deterministic replay. | 

## 11. Deployment & Upgrade Lifecycle

`caatinga.config.ts` controls build feature flags and deployment arguments:

```
const release = process.env.ORACLE_RELEASE ?? "2";
buildFeatures: release === "1" ? [] : ["--features", "v2"],
deployArgs: { admin: "${source.address}", reporter: "GABKJ2V5…YM4W" },

```

| Lifecycle Stage | Command | Outcome | 
| ----- | ----- | ----- | 
| **Verify Toolchain** | `npm run doctor` | Executes `ctg doctor` to validate Rust, Stellar CLI, and target toolchains. | 
| **Compile WASM** | `npx ctg build oracle` | Outputs optimized WASM binary to `contracts/oracle/target/wasm32v1-none/release/`. | 
| **Initial Deploy (v1)** | `npm run deploy:v1` | Deploys Release 1 to Stellar and initializes `caatinga.artifacts.json`. | 
| **In-Place Upgrade (v2)** | `npm run upgrade:v2` | Uploads Release 2 WASM, upgrades contract in place, and archives v1 hash in `history`. | 
| **Inspect Deployment** | `npm run status` | Runs `ctg status` and `ctg inspect oracle` against the active network. | 

### Active Testnet Deployment Details

* **Contract Address:** `CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM`

* **Release 1 WASM Hash:** `a9dd478d05673835075b75ef536d015d1c749caf87f9990f6cf3bdf42996d646`

* **Release 2 WASM Hash:** `f32eefc4f84c93ed9f56f0cccd5e41c1e12031f1870c6c8ee0028f391931e51d`

* **Admin Public Key:** `GBLHMPEAXOLU4WPX4VQINSJHLEAVK2Y6NO2T32RYQN5QERLO5SIRVWXA`

* **Reporter Public Key:** `GABKJ2V5L3IQ3RAJZ6HJJ3L3GF5ZZMBKTAUIT63OJKLAE57YULLBYM4W`

## 12. Test Suite & Verification

`vigia` ships with **61 automated tests** covering both the Node.js backend and the Rust Soroban contract:

```
npm test                # Execute all Node.js, contract, and typecheck suites
npm run test:js         # 38 Node.js unit and integration tests
npm run test:contract   # 23 Soroban contract tests (Release 1 + Release 2 with --features v2)
npm run typecheck       # Strict TypeScript verification (tsc --noEmit)

```

### Coverage Matrix

* **Retry & Circuit Breaker (`test/retry.test.ts`)**: Error classification accuracy, full-jitter backoff ceilings, and state transitions (`closed` → `open` → `half-open` → `closed`).

* **Artifact Resolution (`test/artifacts.test.ts`)**: Strkey/hash validation, diff detection (`upgrade`, `redeploy`, `rollback`), corrupt JSON resilience, and `fs.watch` triggers.

* **SQLite Store (`test/store.test.ts`)**: Idempotent job enqueueing, deterministic ordering, state machine transitions, and event deduplication.

* **Event Decoder (`test/decode.test.ts`)**: Schema v1 and v2 `reading` tuples, `drought`, `upgrading`, `reporter_set`, and graceful handling of unknown event topics.

* **Keeper Integration (`test/keeper.test.ts`)**: Read-before-write skipping, conflict dead-lettering, transient retries vs. permanent failures, post-crash hash reconciliation, expired transaction requeueing, and chaos proxy fault injection.

* **Soroban Contract (`contracts/oracle/src/test.rs`)**: Reporter/admin authorization checks, idempotent duplicate reports, `ConflictingReading` / `ReadingTooLarge` / `TooManyStations` errors, TTL extensions, admin-only upgrades, and Release 2 dry-streak/drought emission logic.

## 13. End-to-End Chaos & Recovery Verification

`scripts/scenario.ts` automates a full-lifecycle verification suite against live Stellar testnet infrastructure:

1. Boots `vigia` against a clean SQLite database and initiates historical backfill writes.

2. Activates the chaos proxy at a **45%** RPC failure rate for `30 s`, escalates to **85%** for `15 s` to trip the circuit breaker, and restores normal network conditions.

3. Traps the first confirmed outbound broadcast log (`"sent":true`) and terminates the process immediately via `SIGKILL`.

4. Restarts `vigia` on the existing database to verify write-ahead transaction hash reconciliation without duplicate submission.

5. Submits a conflicting historical overwrite and an out-of-range `999.9 mm` reading via `/api/admin/readings` to verify dead-letter routing.

6. Executes `ctg upgrade oracle` in place while active queue writes are draining.

7. Archives final REST/Prometheus snapshots into `media/api/` and structured telemetry into `media/session.jsonl`.

The accompanying walkthrough video (`media/vigia-demo.mp4`) is rendered deterministically from `media/session.jsonl` using Puppeteer frame capture, synthesized audio cues (`video/music.mjs`), and FFmpeg `-14 LUFS` loudness normalization:

```
cd video && npm install
node build-data.mjs && node render.mjs     # Renders media/vigia-demo.mp4
node render.mjs --stills 20,91,125         # Exports individual verification frames

```

## 14. Project Structure

```
contracts/oracle/        Soroban smart contract (Rust) & unit tests (v1 default, v2 via --features v2)
caatinga.config.ts       Network, build feature, and deployment parameter configuration
caatinga.artifacts.json  Live deployment artifact registry (source of truth for contract resolution)
src/                     Backend keeper, indexer, artifact watcher, retry/breaker engine, and HTTP/SSE API
public/                  Zero-CDN operations dashboard (index.html, style.css, app.js, state.js)
test/                    Node.js unit and integration test suites (node:test)
scripts/scenario.ts      Automated end-to-end fault-injection and live upgrade verification runner
media/                   Recorded session logs, API snapshots, and walkthrough video
video/                   Deterministic session replay renderer and audio synthesizer
docs/                    Operational guides (KEY_MANAGEMENT.md, FAILURE_EVIDENCE.md, BUILD_NOTES.md)

```

## 15. Known Constraints & Roadmap

### Current Operational Constraints

* **Single-Leader Keeper**: While SQLite write locks and on-chain idempotency prevent duplicate writes if two instances share a database, active multi-node leader election is not yet implemented.

* **Immutable Historical Readings**: By design, `report()` rejects updates to already-committed `(station, day)` keys (`ConflictingReading`). Authenticated administrative corrections require a dedicated contract entrypoint.

* **Reanalysis Weather Source**: Open-Meteo provides gridded reanalysis data suitable for regional monitoring and oracle pipelines, rather than hardware-attested physical rain gauges.

* **Process-Local Metrics**: In-memory Prometheus counters (`/api/metrics`) reset across process restarts (persistent counts remain stored in SQLite and `session.jsonl`).

* **Windows Signal Semantics**: POSIX `SIGTERM`/`SIGINT` graceful shutdown hooks cannot be triggered externally by another process on Windows; crash recovery reconciliation handles abrupt termination on Windows hosts.

### Planned Enhancements

* **Multi-Instance Lease Coordination**: SQLite/distributed lease locking for active-passive high-availability keeper deployments.

* **Audited Admin Corrections (Release 3)**: Add an admin-signed `correct(station, day, new_rain_dmm)` contract method that emits a dedicated `corrected` audit event.

* **Mainnet KMS & Hardware Signer Support**: Pluggable signing adapters for AWS KMS, GCP Cloud KMS, and hardware security modules.

* **Outbound Drought Webhooks**: Configurable HTTP webhook dispatchers triggered whenever a station emits an on-chain `drought` event.

* **Native Artifact Watch API**: Upstream integration with `@caatinga/core` event emitters to complement filesystem polling.

## 16. FAQ

**Why resolve the contract ID from `caatinga.artifacts.json` instead of `.env`?**
Environment variables go stale immediately after a redeployment or network migration. Because deployment tooling writes the canonical `contractId` and `wasmHash` directly to `caatinga.artifacts.json`, reading and watching that file guarantees `vigia` always targets the active deployment without manual configuration edits.

**What happens if another operator upgrades the contract on-chain before updating local artifacts?**
`vigia` polls the live WASM bytecode hash directly from the Stellar ledger every `10 s`. When the on-chain hash diverges from `caatinga.artifacts.json`, `vigia` flags `sync: "drift"`, switches `/api/health` to `503`, and sets `vigia_artifact_in_sync` to `0`—while continuing to process readings uninterrupted because `report()` maintains ABI compatibility across releases.

**Can a process crash or power loss cause a duplicate reading submission?**
No. `vigia` persists the signed transaction hash to SQLite *before* calling `sendTransaction`. On restart, it queries `getTransaction(tx_hash)` to reconcile the exact ledger outcome before deciding whether to requeue. Even if a duplicate were ever broadcast, the smart contract's `report()` function is idempotent and returns `false` without mutating state.

**Why are rainfall amounts represented in `dmm`?**
Soroban smart contracts operate on deterministic integer arithmetic without floating-point types. Storing tenths of a millimeter as `u32` (`12.4 mm` -> `124 dmm`) preserves standard `0.1 mm` meteorological resolution with zero rounding ambiguity.

**What does "vigia" mean?**
*Vigia* is Portuguese for watchman or lookout—a service that stays awake continuously to monitor the chain, guard data integrity, and handle failures automatically.

Built on **Stellar** · Powered by **Soroban** smart contracts · **MIT License**
