# vigia.

**A Stellar backend for a Soroban contract that keeps running while the contract is upgraded.**

vigia is a keeper, event indexer and HTTP API for `oracle`, a rainfall oracle smart contract running on Stellar testnet. Each day it reads rainfall for six towns in Brazil's semi-arid north-east (the Caatinga) from Open-Meteo. It writes each reading to the contract exactly once and indexes every event the contract emits. It serves all of it through a REST and SSE API and a live dashboard.

vigia hardcodes no contract ID anywhere. It reads the ID from the deployment artifacts file (`caatinga.artifacts.json`), watches that file, and polls the chain for the WASM that is actually running. In the recorded demo, an in-place Soroban upgrade replaced the contract's code while vigia was writing to it. vigia noticed, switched to the new event schema and kept writing, with no restart.

| | |
|---|---|
| **Repository** | https://github.com/Muyideen-js/vigia-stellar |
| **Video demo** (2:48, with narration and sound) | [media/vigia-demo.mp4](media/vigia-demo.mp4) |
| **Contract (testnet)** | [`CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM`](https://stellar.expert/explorer/testnet/contract/CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM) |
| **Build notes** | [docs/BUILD_NOTES.md](docs/BUILD_NOTES.md) |
| **Failure evidence** | [docs/FAILURE_EVIDENCE.md](docs/FAILURE_EVIDENCE.md) |
| **Key management** | [docs/KEY_MANAGEMENT.md](docs/KEY_MANAGEMENT.md) |

---

## Contents

1. [What the demo proves](#what-the-demo-proves)
2. [Quick start](#quick-start)
3. [Architecture](#architecture)
4. [The contract and its two releases](#the-contract-and-its-two-releases)
5. [Resolving the contract from deployment artifacts](#resolving-the-contract-from-deployment-artifacts)
6. [Upgrading while the service runs](#upgrading-while-the-service-runs)
7. [Reliability: retries, breaker, idempotency, crash recovery](#reliability)
8. [API reference](#api-reference)
9. [The dashboard](#the-dashboard)
10. [Configuration](#configuration)
11. [Deploying and upgrading on Stellar](#deploying-and-upgrading-on-stellar)
12. [Tests](#tests)
13. [The demo scenario and the video](#the-demo-scenario-and-the-video)
14. [Project layout](#project-layout)
15. [Limitations and roadmap](#limitations-and-roadmap)
16. [FAQ](#faq)

---

## What the demo proves

`npm run scenario` drives the real service against testnet in one 5-minute session. Every number below comes from that recorded run ([media/scenario.log](media/scenario.log), [media/session.jsonl](media/session.jsonl), [media/api/](media/api/)).

| Capability | What happened in the run |
|---|---|
| Talks to a Soroban contract on Stellar | 83 readings written to `oracle` with `report(station, day, rain_dmm)`; 85 contract events indexed |
| Resolves contract IDs from deployment artifacts | The contract ID and WASM hash come from the deployment artifacts file, `caatinga.artifacts.json`. `GET /api/contract` reports `"resolvedFrom": "caatinga.artifacts.json"` |
| Keeps working through an upgrade | An in-place Soroban upgrade ran mid-session. The on-chain WASM changed from `a9dd478d…` to `f32eefc4…`, the contract ID stayed the same, and vigia switched to release 2 in 0.3 s without a restart |
| Error handling | 59 RPC failures were injected (503, connection reset, 429) at 45% and then 85% failure rates. Every one was retried with backoff, and the circuit breaker opened and closed several times |
| Retries | Full-jitter exponential backoff, with each failure classified as transient, bad sequence, fee, permanent or unknown |
| Idempotency | The process was killed with `SIGKILL` while a transaction was in flight. After restart it looked the transaction up by hash, found it already confirmed in ledger 6116710, and sent nothing again |
| Bad input | One conflicting correction and one implausible 999.9 mm reading. The contract refused both, and both went to the dead-letter list instead of being retried forever |
| Secure key management | No secrets in the repository. The signing key comes from the Stellar CLI keystore or an injected environment variable, and vigia refuses to start if that key is not the contract's `reporter()`. See [docs/KEY_MANAGEMENT.md](docs/KEY_MANAGEMENT.md) |

---

## Quick start

Requirements:

- **Node.js 24 or newer.** vigia runs TypeScript directly through Node's type stripping, so there is no build step, and it uses `node:sqlite`.
- **Stellar CLI**, to hold keys and to deploy.
- **Rust 1.96 with the `wasm32v1-none` target**, only if you build or deploy the contract yourself.

### 1. Run against the contract already deployed on testnet

```bash
git clone https://github.com/Muyideen-js/vigia-stellar && cd vigia-stellar
npm install

# The keeper signs as the contract's reporter. Writing needs the reporter key.
# Without it, use a key of your own: deploy your own copy (step 2).
stellar keys generate vigia-reporter --network testnet --fund   # skip if you already have it

cp .env.example .env    # optional: every setting has a default
npm start               # → http://localhost:8787
```

If the signing key is not the contract's reporter, vigia refuses to start and says why:

```text
refusing to start: key GXXXX… (stellar CLI identity "vigia-reporter") is not the contract's reporter GABKJ2V5…
```

This check is deliberate: it is better than sending transactions that are bound to fail.

### 2. Deploy your own copy and own the whole lifecycle

Run these in Git Bash, macOS or Linux; the npm scripts use POSIX environment syntax.

```bash
stellar keys generate vigia-admin    --network testnet --fund
stellar keys generate vigia-reporter --network testnet --fund
# put your reporter's G… address in caatinga.config.ts → deployArgs.reporter

npx ctg build oracle
npm run deploy:v1          # deploy release 1 to Stellar, writes caatinga.artifacts.json
npm start                  # in another terminal: vigia resolves the new ID itself
npm run upgrade:v2         # in-place Soroban upgrade while vigia runs; watch the dashboard switch
```

### 3. Re-run the recorded demo

```bash
npm run scenario   # ~5 min against testnet: chaos, a kill -9, bad readings, a live upgrade
```

This needs both identities, and it upgrades the contract it finds in your artifacts file, so run it on your own deployment.

---

## Architecture

```mermaid
flowchart LR
  subgraph Deploy
    CFG[caatinga.config.ts] -->|deploy / upgrade| ART[(caatinga.artifacts.json)]
  end
  OM[Open-Meteo<br/>daily rainfall] --> K
  ART -->|readArtifacts + fs.watch| R[Artifact resolver]
  R --> K[Keeper]
  R --> I[Indexer]
  K -->|simulate · sign · send| CH{{Chaos proxy<br/>off in production}}
  I -->|getEvents| CH
  CH --> RPC[Soroban RPC<br/>testnet]
  RPC --> C[(oracle contract)]
  K <--> DB[(SQLite<br/>jobs · events · kv)]
  I --> DB
  K & I & R --> BUS[Signal bus]
  BUS --> API[REST + SSE API]
  API --> UI[Dashboard]
  BUS --> REC[(session.jsonl)]
```

These are the moving parts, each in one file under [`src/`](src):

| Module | Job |
|---|---|
| [`artifacts.ts`](src/artifacts.ts) | Resolves the contract from the deployment artifacts, compares old and new artifacts (upgrade, redeploy or rollback), and watches the file with `fs.watch` plus a 5 s poll. If the file fails to parse, it keeps the last good copy. |
| [`chain.ts`](src/chain.ts) | Thin Soroban RPC client. Covers simulation, `prepareTransaction`, signing, sending and polling for the result, plus a read of the instance entry to find which WASM is actually running. Every call goes through retries and the breaker. |
| [`retry.ts`](src/retry.ts) | Classifies failures, computes full-jitter exponential backoff and runs the circuit breaker. |
| [`keeper.ts`](src/keeper.ts) | A durable job queue with one job per `station:day`. It reads before it writes, saves the transaction hash before it sends, and reconciles after a crash. |
| [`indexer.ts`](src/indexer.ts) | Polls `getEvents` from a cursor saved in the database. It decodes both event schemas and follows every contract ID in the artifact history. |
| [`store.ts`](src/store.ts) | SQLite in WAL mode. Inserts are idempotent: the job key and the RPC event id are primary keys. |
| [`weather.ts`](src/weather.ts) | Open-Meteo client. It keeps only completed days (Fortaleza time) and converts millimetres to tenths of a millimetre. |
| [`keys.ts`](src/keys.ts) | Loads the reporter key from the environment or the Stellar CLI keystore and never logs it. |
| [`api.ts`](src/api.ts) | REST, Prometheus metrics, SSE, admin endpoints with token auth, and the static dashboard. |
| [`bus.ts`](src/bus.ts) + [`public/state.js`](public/state.js) | One reducer shared by the server snapshot, the live dashboard and recorded replays, so all three always agree. |
| [`chaos.ts`](src/chaos.ts) | A local HTTP proxy that injects RPC failures at a chosen rate. It is used to prove the failure handling works. |

The flow of one reading:

```mermaid
sequenceDiagram
  participant W as Open-Meteo
  participant K as Keeper
  participant DB as SQLite
  participant C as oracle (Soroban)
  W->>K: petrolina 2026-11-30 = 0.7 mm
  K->>DB: INSERT OR IGNORE job petrolina:20787 (7 dmm)
  K->>C: simulate reading(petrolina, 20787)
  alt already on-chain with the same value
    C-->>K: Some(7) → mark confirmed (duplicate), send nothing
  else on-chain with a different value
    C-->>K: Some(9) → dead letter: ConflictingReading
  else not on-chain
    K->>K: build, prepare, sign → hash known
    K->>DB: state=submitted, tx_hash, max_time   (before sending)
    K->>C: sendTransaction
    K->>C: getTransaction(hash) until SUCCESS / FAILED / EXPIRED
    K->>DB: confirmed + ledger
  end
```

---

## The contract and its two releases

[`contracts/oracle/src/lib.rs`](contracts/oracle/src/lib.rs) is built with soroban-sdk 27. Both releases come from the same source: release 2 is compiled with the Cargo feature `v2`. Both use the same storage layout, so an in-place upgrade keeps every reading.

| | Release 1 | Release 2 |
|---|---|---|
| `report(station, day, rain_dmm) -> bool` | ✓, returns `false` if the identical reading is already stored | ✓, the same |
| `reading`, `latest`, `stations`, `admin`, `reporter`, `release` | ✓ | ✓ |
| `dry_streak(station)` | — | ✓, consecutive days under 1.0 mm |
| `reading` event data | `[day, rain]` | `[day, rain, dry_streak]` |
| `drought` event | — | emitted when a streak reaches 5 days |
| `upgrade(wasm_hash)` | admin only; emits `upgrading(from_release, new_wasm_hash)` | the same |

Guards that make the contract a backstop:

- `ConflictingReading` (#1): a station and day can be written once, and a different value is refused. Corrections need an explicit admin path. The keeper never silently overwrites.
- `ReadingTooLarge` (#2): anything over 500.0 mm in one day is refused as implausible.
- `TooManyStations` (#3) and `InvalidDay` (#4): bound storage growth.
- Only `reporter` can `report`, and only `admin` can `upgrade` or `set_reporter`. Separating the two means the hot key in the service cannot change the contract's code.
- Every write extends the TTL of instance and persistent entries.

---

## Resolving the contract from deployment artifacts

vigia starts by reading the deployment artifacts, not a constant:

```ts
// src/artifacts.ts
const artifacts = await readArtifacts(projectDir);          // @caatinga/core
const entry = artifacts.networks[network].contracts["oracle"];
// validated: contractId must be a C… strkey, wasmHash 64 hex chars
```

Then it keeps asking:

- **The file changes** (a deploy, an upgrade or a rollback rewrites it). `ArtifactWatcher` sees it within about 300 ms, or within 5 s via the poll if `fs.watch` misses it. `diffArtifacts` compares old and new: the same ID with a new hash is an upgrade; a new ID is a redeploy, so the keeper and indexer retarget; a history entry with reason `rollback` is a rollback.
- **The chain changes without the file changing** (someone upgraded from another machine). Every 10 s (5 s in the demo) vigia reads the contract instance's ledger entry to get the WASM that is really running. A mismatch is reported as `sync: "drift"` in `/api/health`, on the dashboard and in the metric `vigia_artifact_in_sync 0`.
- **The file is broken mid-write.** vigia keeps the last good copy and logs a warning; it does not crash.
- **History.** The indexer reads events for every contract ID in the artifact history, so a redeploy does not orphan old events.

[`caatinga.artifacts.json`](caatinga.artifacts.json) is committed. It is deployment output, not a secret, and it records the upgrade:

```jsonc
"oracle": {
  "contractId": "CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM",
  "wasmHash":   "f32eefc4f84c93ed9f56f0cccd5e41c1e12031f1870c6c8ee0028f391931e51d",   // release 2
  "upgradeStrategy": "in-place",
  "history": [{ "wasmHash": "a9dd478d05673835075b75ef536d015d1c749caf87f9990f6cf3bdf42996d646",  // release 1
                "reason": "upgrade", "upgradeType": "in-place", "supersededAt": "2026-12-07T01:34:20.289Z" }]
}
```

---

## Upgrading while the service runs

This is the timeline from the recorded run. Session time is measured from the service's first start.

| Session time | Event |
|---|---|
| 0:00 | vigia starts on release 1 and resolves `CA3JFL65…` from artifacts; backfill of 14 days × 6 stations begins |
| 2:40 | `npm run upgrade:v2` starts: release 2 is built with `--features v2` and uploaded, then the contract is upgraded in place |
| 2:58.1 | The chain check sees WASM `f32eefc4…` running. Status: **drift** (the chain is ahead of the file) and lifecycle "Network now runs release 2" |
| 2:58.4 | The deploy tool rewrites `caatinga.artifacts.json`, the watcher sees an **upgrade** and status returns to in-sync |
| 2:59.8 | The indexer picks up the contract's own `upgrading` event (ledger 6116722, tx `f87dedf2…`) |
| 3:00 → | Readings now carry `dry_streak`, decoded as schema 2. The station cards show dry streaks, and the keeper keeps draining the queue |
| 5:21 | Final queue: **83 confirmed, 2 dead, 0 lost** |

From the deploy tool's output in [media/scenario.log](media/scenario.log):

```text
ctg | ✔ Upgrade complete
ctg | ℹ Contract ID: CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM
ctg | ℹ WASM hash: f32eefc4f84c93ed9f56f0cccd5e41c1e12031f1870c6c8ee0028f391931e51d
ctg | ℹ Artifacts updated: …/vigia/caatinga.artifacts.json
scenario: ctg upgrade exited 0
```

Why the service survives:

- Writes go through `report`, which keeps the same signature in both releases.
- Decoding is driven by the data: a `reading` event with 2 values is schema 1, and one with 3 values is schema 2. Older events stay readable.
- Features are driven by the running release. The service calls `release()` and enables `dry_streak` only once the chain reports release 2; it does not trust the file for that.
- Jobs already in flight when the WASM changes are unaffected: Soroban executes each transaction against the code live in its ledger.

---

<a id="reliability"></a>
## Reliability: retries, breaker, idempotency, crash recovery

### Failure classification ([`src/retry.ts`](src/retry.ts))

| Kind | Examples | What vigia does |
|---|---|---|
| `transient` | HTTP 429 or 5xx, `ECONNRESET`, `ETIMEDOUT`, `TRY_AGAIN_LATER`, socket hang-up | Retry with full-jitter backoff, `min(30 s, 800 ms × 2ⁿ) × random` |
| `bad-seq` | `txBadSeq` | Retry immediately; the account sequence is refetched on rebuild |
| `fee` | `txInsufficientFee` | Retry immediately; the transaction is re-prepared and the resource fee re-simulated |
| `permanent` | `Error(Contract, #1..#4)`, auth failures | No retry. The job becomes a **dead letter** with the contract's error name |
| `unknown` | anything else | Retried up to `VIGIA_MAX_ATTEMPTS`, then dead letter |

### Circuit breaker

After 5 consecutive failures the breaker opens. RPC calls then fail fast with code `breaker-open` for 12 s, and a single probe is let through (half-open). A success closes the breaker; a failure opens it again. This keeps a struggling RPC node from being hammered, and in the demo the state change is visible on the dashboard.

### Idempotency in three layers

1. **The job key.** A `station:day` job is inserted with `INSERT OR IGNORE`. Fetching the weather again, restarting or backfilling twice never makes a second job.
2. **Read before write.** Before sending, the keeper simulates `reading(station, day)`. If the same value is already on-chain, the job is confirmed as a duplicate and no fee is paid. If a different value is there, it is a conflict and goes to the dead letters.
3. **Hash before send.** The transaction is fully built and signed, so its hash is known. The keeper saves `state=submitted, tx_hash, max_time` to SQLite and only then calls `sendTransaction`. If the process dies at any point after that, the restart finds the job in `submitted` and calls `getTransaction(hash)`:
   - `SUCCESS`: confirmed, with the ledger number;
   - `FAILED`: classified like any other error;
   - `NOT_FOUND` after `max_time` has passed: the transaction can never land, so the job is safely requeued;
   - `NOT_FOUND` before `max_time`: wait and ask again.

The contract is the last line of defence: re-sending an identical reading returns `false` and changes nothing.

### Crash test from the run

```text
01:33:15.285Z scenario: killed pid 22912 with paulo_afonso:20784 in flight
01:33:19.290Z scenario: restarting vigia on the same database
lifecycle  Reconciling 1 in-flight transaction — looked up by hash, never re-sent blindly
lifecycle  paulo_afonso:20784 was already confirmed in ledger 6116710 — tx 72fb97bc05… found by hash; nothing re-sent
```

The full transaction hash is `72fb97bc0516b5e2186554b1948c50799fd810bb96f0dd2500769c111a0ea1ba`, and the contract holds exactly one reading for that day.

Full evidence, including the chaos numbers, the breaker transitions and the dead letters, is in [docs/FAILURE_EVIDENCE.md](docs/FAILURE_EVIDENCE.md).

### Shutdown

On `SIGINT` or `SIGTERM` vigia stops the watcher and indexer, lets the keeper finish the job in hand (up to 20 s), closes SQLite and exits. If it is killed harder than that, the reconciliation above takes over. (On Windows, Node cannot catch a signal sent by another process, which is one more reason the reconciliation path matters.)

---

## API reference

The default address is `http://localhost:8787`. All responses are JSON unless noted.

| Method & path | Description |
|---|---|
| `GET /api/health` | `200` when RPC is reachable, the breaker is not open and the artifact matches the chain; `503` otherwise. Returns status, uptime, contract `{release, sync}`, breaker, lag in ledgers and queue counts |
| `GET /api/contract` | The resolved contract: `resolvedFrom`, `contractId`, `release`, `wasmHash`, chain WASM, `sync`, enabled `features`, and the artifact `history` |
| `GET /api/state` | The full reducer snapshot, the same one the dashboard renders |
| `GET /api/stations` | The six stations, each with its latest reading, dry streak and drought flag |
| `GET /api/stations/:id/readings` | Confirmed readings for one station, newest first |
| `GET /api/events?type=&station=&contract=&limit=&before=` | Indexed contract events (`reading`, `drought`, `upgrading`, `reporter_set`) with ledger, tx hash and schema version |
| `GET /api/jobs?state=&limit=` | Keeper jobs: `queued`, `submitted`, `retry_wait`, `confirmed` or `dead`, with the last error |
| `GET /api/metrics` | Prometheus text format: `vigia_jobs{state}`, `vigia_retries_total`, `vigia_rpc_errors_total`, `vigia_dead_letters_total`, `vigia_events_indexed`, `vigia_index_lag_ledgers`, `vigia_contract_release`, `vigia_breaker_open`, `vigia_artifact_in_sync` |
| `GET /api/stream` | Server-Sent Events: a snapshot first, then every signal live |
| `POST /api/admin/chaos` `{"rate":0.45}` | Sets the injected RPC failure rate |
| `POST /api/admin/readings` `{"station","day","rain_dmm"}` | Queues a manual reading or correction (the contract still refuses conflicts) |
| `POST /api/admin/pause` `{"paused":true}` | Pauses or resumes the keeper |

The admin endpoints need `Authorization: Bearer $VIGIA_ADMIN_TOKEN`, which is compared in constant time. If no token is configured, they always answer `403`.

Real responses captured at the end of the demo run are in [`media/api/`](media/api/).

---

## The dashboard

Open `http://localhost:8787`. Its style is dark ink, paper-white type, a lime signal colour and bracketed section numbers. It is set in Bricolage Grotesque, Inter and JetBrains Mono, which are served locally from `@fontsource-variable`, so the page needs no CDN.

- **Header chips**: network, contract ID, running release, artifact ⇄ chain sync, breaker state, uptime and ledger.
- **[01] Stations**: latest rainfall, a 14-day bar chart (dry days in amber) and the dry streak. Before the upgrade the streak reads "needs release 2".
- **[02] Keeper queue**: counts by state and the latest jobs, each flashing as it changes state.
- **[03] Contract lifecycle**: resolutions, upgrades, drift, chaos, breaker and reconciliation, newest first.
- **[04] Failure handling**: the injected failure rate, the breaker state and the latest retries with their delays.
- **[05] Indexed events**: the decoded event feed, tagged `v1` or `v2` by schema.

The dashboard also replays recorded sessions: `/?replay=/replay/session.jsonl` runs the same reducer over a recording. That is how the video was made, from real data with nothing mocked.

---

## Configuration

Every setting is an environment variable with a safe default. See [`.env.example`](.env.example).

| Variable | Default | Meaning |
|---|---|---|
| `VIGIA_NETWORK` | `testnet` | The Stellar network to resolve from `caatinga.config.ts` and the artifacts |
| `VIGIA_CONTRACT` | `oracle` | The contract name in the artifacts |
| `VIGIA_REPORTER_IDENTITY` | `vigia-reporter` | The Stellar CLI identity to sign with |
| `VIGIA_REPORTER_SECRET` | — | Alternative to the identity, for secret managers. Never commit it |
| `VIGIA_ADMIN_TOKEN` | — | Bearer token for `/api/admin/*`. Leave it unset to disable admin |
| `PORT` / `HOST` | `8787` / `127.0.0.1` | Where the API listens |
| `VIGIA_DB` | `data/vigia.db` | SQLite file |
| `VIGIA_BACKFILL_DAYS` | `7` | Days to backfill on first start |
| `VIGIA_WEATHER_EVERY_MS` | `900000` | How often to fetch the weather |
| `VIGIA_MAX_ATTEMPTS` | `8` | Attempts before a job becomes a dead letter |
| `VIGIA_TX_TIMEOUT_SEC` | `45` | Transaction validity window (`max_time`) |
| `VIGIA_CHAOS_RPC_FAIL_RATE` | `0` | Start with failure injection on (demo only) |
| `VIGIA_INDEX_EVERY_MS` / `VIGIA_CHAIN_CHECK_EVERY_MS` | `4000` / `10000` | Indexer poll and on-chain WASM check intervals |
| `VIGIA_RECORD` | — | Append every signal to a JSONL file (used for replays and the video) |

---

## Deploying and upgrading on Stellar

[`caatinga.config.ts`](caatinga.config.ts) chooses the release with one environment variable:

```ts
const release = process.env.ORACLE_RELEASE ?? "2";
// buildFeatures are passed straight to `stellar contract build`
buildFeatures: release === "1" ? [] : ["--features", "v2"],
deployArgs: { admin: "${source.address}", reporter: "GABKJ2V5…YM4W" },
```

| Step | Command | Result |
|---|---|---|
| Check the toolchain | `npm run doctor` | `ctg doctor` |
| Build | `npx ctg build oracle` | WASM in `contracts/oracle/target/wasm32v1-none/release/` |
| Deploy release 1 | `npm run deploy:v1` | Contract created; `caatinga.artifacts.json` written |
| Upgrade to release 2 | `npm run upgrade:v2` | Same contract ID, new WASM; the old hash moves to `history` |
| Inspect | `npm run status` | `ctg status` and `ctg inspect oracle` |

The testnet deployment that is live today:

- **Contract:** `CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM`
- **Release 1 WASM:** `a9dd478d05673835075b75ef536d015d1c749caf87f9990f6cf3bdf42996d646`
- **Release 2 WASM:** `f32eefc4f84c93ed9f56f0cccd5e41c1e12031f1870c6c8ee0028f391931e51d`
- **Admin:** `GBLHMPEAXOLU4WPX4VQINSJHLEAVK2Y6NO2T32RYQN5QERLO5SIRVWXA`
- **Reporter:** `GABKJ2V5L3IQ3RAJZ6HJJ3L3GF5ZZMBKTAUIT63OJKLAE57YULLBYM4W`

---

## Tests

```bash
npm test            # everything
npm run test:js     # 38 Node tests
npm run test:contract   # 23 contract tests: release 1 suite, then release 1 + 2 suites with --features v2
npm run typecheck   # tsc --noEmit, strict
```

What they cover:

- **retry**: classification of every failure kind, backoff bounds and breaker transitions (closed, open, half-open, closed).
- **artifacts**: resolution, validation, and diffs for upgrade, redeploy and rollback. A corrupt file keeps the last good copy, and the watcher reacts to rewrites.
- **store**: idempotent enqueue, ordering, state transitions and event de-duplication.
- **decode**: v1 and v2 `reading` events, `drought`, `upgrading`, `reporter_set`, and unknown topics.
- **keeper**, against a fake chain:
  - an already-on-chain value is skipped and a conflict goes to the dead letters;
  - transient errors are retried and permanent errors are not;
  - after a crash, an in-flight transaction found by hash is not re-sent;
  - an `EXPIRED` transaction is requeued;
  - the chaos proxy really injects failures.
- **contract**:
  - auth;
  - an idempotent re-report;
  - the conflict, too-large and too-many-stations errors;
  - TTL bumps;
  - the admin-only upgrade and its event;
  - for release 2: dry streaks, the drought event at 5 days, and the v2 event shape.

---

## The demo scenario and the video

[`scripts/scenario.ts`](scripts/scenario.ts) is the script behind the video. It starts vigia on a fresh database and then:

1. waits 50 s while the backfill writes;
2. turns chaos on at 45% for 30 s, then 85% for 15 s to trip the breaker, then off;
3. waits for the first `"sent":true` log line and sends `SIGKILL`;
4. restarts on the same database and watches the reconciliation;
5. submits a conflicting correction and a 999.9 mm reading through the admin API;
6. runs `ctg upgrade oracle` while vigia is writing;
7. waits for the queue to drain, then saves API snapshots to `media/api/`.

Every signal is recorded to `media/session.jsonl`. The video in [`video/`](video) is rendered from that recording:

- **Picture.** Puppeteer steps the dashboard's replay mode frame by frame inside a motion-designed stage (`stage.html` and `timeline.js`). The spring animations are pure functions of time, so a render is deterministic.
- **Narration.** Text-to-speech (`narration.json`).
- **Music and sound.** Score and effects are synthesized from code in `music.mjs`: a 104 BPM A-minor bed, whooshes on scene cuts, a glitch on each retry, a thud on the kill and a riser on the upgrade.
- **Mix.** ffmpeg ducks the music under the voice with side-chain compression and normalises to −14 LUFS.

```bash
cd video && npm install
node build-data.mjs && node render.mjs     # → media/vigia-demo.mp4
node render.mjs --stills 20,91,125         # single frames for review
```

---

## Project layout

```text
contracts/oracle/        Soroban contract (release 1 default, release 2 = --features v2) + tests
caatinga.config.ts       deploy config: contract, build features, deploy args, networks
caatinga.artifacts.json  deployment output — the source of truth vigia reads
src/                     the service (see Architecture)
public/                  dashboard: index.html, style.css, app.js, state.js (shared reducer)
test/                    node:test suites
scripts/scenario.ts      the recorded end-to-end demo
media/                   demo recording, scenario log, API snapshots, the video
video/                   the film: stage, timeline, narration, synthesized score, renderer
docs/                    key management, failure evidence, build notes
```

---

## Limitations and roadmap

These are true today:

- There is one keeper process. Two instances against one database are safe, because SQLite locks and the contract refuses duplicates, but they are not coordinated. Leader election is not built.
- Corrections are refused by design (`ConflictingReading`). A real oracle would want an admin-signed `correct()` with an audit event. That is not built.
- Open-Meteo is a modelled reanalysis, not a rain gauge. It is good enough to exercise the system, not to settle insurance claims.
- Counters in `/api/metrics` reset when the process restarts. In the demo snapshot, `vigia_retries_total 0` belongs to the second process, which saw no injected failures. The 59 retries happened in the first process and are in `session.jsonl`.
- Graceful-shutdown signals cannot be demonstrated on Windows; crash reconciliation covers that case.

Ideas not built yet:

- [ ] Multi-instance keepers with a lease row in the database
- [ ] An admin correction flow, and release 3 with `correct()`
- [ ] Mainnet config with a hardware or KMS signer
- [ ] Webhooks on `drought` events
- [ ] A `ctg`-level artifact watch API, instead of `fs.watch` (see the friction log)

---

## FAQ

**Why not hardcode the contract ID in `.env`?** The ID would go stale the first time someone redeployed. The deploy step already writes the truth to the artifacts file, so vigia reads that and checks it against the chain.

**What if someone upgrades from another machine and my artifacts file is old?** vigia polls the WASM that is actually on-chain. The mismatch shows up as `sync: drift`, `/api/health` returns 503, and `vigia_artifact_in_sync` drops to 0. vigia keeps working, because `report` has the same signature, and it tells you the file is stale.

**Can a crash double-write a reading?** No. The hash is saved before sending and looked up after a restart, and the contract would refuse a second, different value anyway. Re-sending an identical value is a no-op that returns `false`.

**Why are amounts in "dmm"?** Tenths of a millimetre as a `u32`. Soroban has no floats, and 0.1 mm is the resolution weather services report.

**Why "vigia"?** Portuguese for *watchman* or *lookout*: the one who stays up so the others don't have to.

---

<sub>Built on Stellar · Soroban smart contracts. MIT licensed.</sub>
