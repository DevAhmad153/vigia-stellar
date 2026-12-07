# Key management

vigia signs transactions, so it holds a key. This document covers which key that is, where it lives and what it cannot do.

## Two keys, two jobs

| Role | Identity (testnet) | Used by | Can |
|---|---|---|---|
| **admin** (cold) | `vigia-admin` → `GBLHMPEAXOLU4WPX4VQINSJHLEAVK2Y6NO2T32RYQN5QERLO5SIRVWXA` | A human, through `npm run deploy:v1` and `npm run upgrade:v2` | Upgrade the contract's WASM; change the reporter |
| **reporter** (hot) | `vigia-reporter` → `GABKJ2V5L3IQ3RAJZ6HJJ3L3GF5ZZMBKTAUIT63OJKLAE57YULLBYM4W` | The vigia service | Call `report()`, and nothing else |

The contract enforces the split: `report` requires `reporter.require_auth()`, while `upgrade` and `set_reporter` require `admin.require_auth()`. If the service's host is compromised, the attacker can at worst write plausible-looking readings. Even then, they cannot overwrite existing readings (`ConflictingReading`) or write absurd values (`ReadingTooLarge`). They cannot replace the contract's code. The fix is one admin call: `set_reporter(new_key)`.

The service never loads the admin key. Upgrades are an operator action, run with `npm run upgrade:v2` and signed by the admin key.

## Where the reporter key comes from

[`src/keys.ts`](../src/keys.ts) checks two sources, in this order:

1. **`VIGIA_REPORTER_SECRET`** in the environment. Use this in production, injected by a secret manager such as systemd `LoadCredential=`, a Docker or Kubernetes secret, a CI secret, Vault or a cloud secret manager.
2. **A Stellar CLI identity**, named by `VIGIA_REPORTER_IDENTITY` (default `vigia-reporter`). vigia runs `stellar keys secret <alias>` as a child process with no shell. The alias is validated against `^[A-Za-z0-9_-]{1,64}$`, so it cannot be used for injection. The key stays in the Stellar CLI's own keystore in your user profile, outside this repository.

Then:

- **The secret is never logged.** Only the public key and the source name (`stellar CLI identity "vigia-reporter"`) appear in logs and on `/api/contract`.
- **The secret is never written to disk** by vigia and never sent anywhere except into `Keypair.sign`.
- **vigia checks the key at startup.** It calls the contract's `reporter()` and refuses to start (exit code 2) if the loaded key is not that address. A misconfigured deploy fails loudly at boot instead of burning fees on failing transactions.

## What is in git, and what is not

| Path | Committed? | Why |
|---|---|---|
| `caatinga.artifacts.json` | yes | Deployment output: contract ID, WASM hash, public addresses. Nothing secret |
| `caatinga.config.ts` | yes | Uses `${source.address}` for the admin; the reporter is a public `G…` address |
| `.env.example` | yes | Documents variables; the secret line is commented out and empty |
| `.env`, `.env.*` | **ignored** | Local overrides |
| `*.secret` | **ignored** | |
| `data/` | **ignored** | SQLite database and local logs |

You can check this yourself:

```bash
git grep -nE "S[A-Z2-7]{55}"        # no Stellar secret seeds
git check-ignore .env data/vigia.db  # both ignored
```

## The admin API token

`/api/admin/*` (chaos, manual readings, pause) needs `Authorization: Bearer $VIGIA_ADMIN_TOKEN`:

- The token is compared with `crypto.timingSafeEqual`.
- If `VIGIA_ADMIN_TOKEN` is unset, the admin endpoints are **disabled** (`403`) rather than open.
- The demo scenario generates a random 24-byte token per run and never prints it.
- The API binds to `127.0.0.1` by default. Expose it through a reverse proxy with TLS if you need remote access.

## Rotating the reporter

```bash
stellar keys generate vigia-reporter-2 --network testnet --fund
stellar contract invoke --id CA3JFL65… --source vigia-admin --network testnet \
  -- set_reporter --reporter $(stellar keys address vigia-reporter-2)
VIGIA_REPORTER_IDENTITY=vigia-reporter-2 npm start
```

The contract emits `reporter_set`, and the indexer records it. A vigia still running with the old key gets `Error(Auth)` on its next write. That error is classified **permanent**, so the job goes to the dead letters instead of retrying in a loop, which makes the mistake visible.

## Mainnet checklist (not done here, because this is a testnet demo)

- [ ] Keep the admin key on a hardware wallet or in a multisig account, never on a server.
- [ ] Inject the reporter secret from a KMS or secret manager, not from a CLI keystore on disk.
- [ ] Fund the reporter with only enough XLM for fees, and alert on its balance.
- [ ] Put the API behind TLS and auth, and keep the admin token in the same secret manager.
