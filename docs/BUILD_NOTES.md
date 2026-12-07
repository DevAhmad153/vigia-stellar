# Build notes

Notes kept while building vigia on Stellar: Soroban (soroban-sdk 27), the Stellar CLI 30.0.1, Node 24 and Rust 1.96 on Windows 11. Deployment is scripted with the open-source `ctg` CLI (`@caatinga/cli` / `@caatinga/core` 3.14.1), which wraps `stellar contract build/deploy/upgrade` and writes the artifacts file vigia reads. Each entry says what I tried, what happened, and the fix.

## 1. `buildFeatures` is passed raw to the build command (medium)

**Tried:** `buildFeatures: ["v2"]`, expecting a list of Cargo feature names, because that is what the option's name suggests.

**Happened:** `ctg build` failed with `error: unrecognized subcommand 'v2'`.

**Why:** the values are appended verbatim to `stellar contract build`.

**Fix:** `buildFeatures: ["--features", "v2"]`.

**Would help:** either take feature names and build the `--features a,b` flag yourselves, or rename the option to `buildArgs`. Either way, document it with an example.

## 2. `buildFeatures` is silently dropped in workspace builds (low)

**Found:** when a project uses `buildRoot` (a workspace build), Caatinga prints `buildFeatures is set on one or more contracts but is ignored in workspace builds` and builds without the features. For a project whose upgrade depends on a feature flag, that produces the wrong WASM.

**Fix:** build with `ctg build oracle` (per contract), which honours `buildFeatures`.

**Would help:** pass the features through to workspace builds as `--package oracle --features v2`, or make it an error rather than a warning.

## 3. `ctg deploy` doesn't build first (low)

**Tried:** `ctg deploy oracle` on a fresh clone.

**Happened:** `CAATINGA_ARTIFACT_NOT_FOUND`, because there was no `.wasm` yet.

**Fix:** run `ctg build` first.

**Would help:** build automatically when the WASM is missing or older than the source, or at least say "run `ctg build oracle` first" in the error.

## 4. Stellar CLI version warning repeats three times per command (low)

**Happened:** each `ctg upgrade` printed `Warning: Stellar CLI 30.0.1 is newer than the last-tested 28.0.0` three times; it is visible in [media/scenario.log](../media/scenario.log).

**Would help:** warn once per process. Better still, ship a tested range so that 30.x isn't treated as unknown.

## 5. The scaffold names the contract `app` (low)

**Happened:** `ctg init` created a contract called `app`. Renaming it meant editing the folder, `Cargo.toml`, `caatinga.config.ts` and the wasm path by hand.

**Would help:** have `ctg init` ask for the contract name, or add a `ctg rename`.

## 6. No API for watching artifacts (medium, and the one that mattered most for this challenge)

**Wanted:** to be told when a deploy, upgrade or rollback changes the artifacts, so a running service can retarget.

**Found:** `@caatinga/core` exposes `readArtifacts` but no watcher or change event.

**Fix:** I built `ArtifactWatcher` myself:

- `fs.watch` with a 300 ms debounce;
- a 5 s polling fallback, because `fs.watch` on Windows misses atomic renames;
- keep the last good copy on parse errors;
- a diff into upgrade, redeploy or rollback, using the history's `reason`.

**Would help:** add `watchArtifacts(dir, cb)` to `@caatinga/core` and write the file atomically. A `ctg status --json` that also reads the on-chain WASM hash would let services detect drift without writing their own ledger-entry decoding.

## 7. Nothing in core reads the running WASM hash (low)

**Wanted:** to compare the artifact's `wasmHash` with what is actually on-chain.

**Fix:** I read the contract instance entry with `getLedgerEntries` and decoded `executable.wasm` myself, in `src/chain.ts`.

**Would help:** add a `getDeployedWasmHash(network, contractId)` helper to core.

## 8. npm scripts with environment prefixes on Windows (low)

`ORACLE_RELEASE=1 ctg deploy …` works in Git Bash but not in cmd or PowerShell, which is the shell npm uses by default on Windows.

**Fix:** document that these scripts need Git Bash.

**Would help:** a `--set KEY=VALUE` or `--profile` flag on `ctg build`/`deploy`/`upgrade` would make release selection portable.

## 9. Windows: PATH and signals (environment)

- **PATH lost in child processes when run from PowerShell.** Caatinga spawns `stellar` and `cargo` with a copied environment. On Windows the variable is spelled `Path`, and the copy ended up with both `Path` and a separate `PATH` that was missing Node and other directories. As a result `ctg` couldn't find tools from PowerShell, while the same commands worked from Git Bash. Workaround: run `ctg` from Git Bash. Suggestion: merge environment keys case-insensitively on Windows before spawning.
- Node on Windows cannot catch `SIGTERM` or `SIGINT` sent by another process, so graceful shutdown can only be shown on Linux or macOS. vigia's crash reconciliation is what keeps it safe on Windows.

## What worked well

- **`ctg upgrade` is excellent.** It kept the contract ID, recorded the old hash in `history` with `reason: "upgrade"` and `upgradeType: "in-place"`, and finished in about 20 s. Because the history is structured, vigia can tell an upgrade from a redeploy or a rollback without guessing.
- **`${source.address}` in `deployArgs`.** Passing the deployer's address to the constructor without hardcoding it is a good touch.
- **`readArtifacts` and `resolveNetwork`** gave vigia everything it needed to find the contract and the RPC URL from the project config. As a result, vigia has no network or contract constants of its own.
- **Artifacts metadata** (rustc version, Caatinga version, checksum) makes a deployment reproducible and auditable.
