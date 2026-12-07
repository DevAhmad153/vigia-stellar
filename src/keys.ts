import { execFileSync } from "node:child_process";
import { Keypair } from "@stellar/stellar-sdk";
import type { Config } from "./config.ts";

/**
 * Load the reporter (hot) key. In order:
 *  1. VIGIA_REPORTER_SECRET, injected by a secret manager / CI secret / systemd credential;
 *  2. a Stellar CLI identity (VIGIA_REPORTER_IDENTITY, default "vigia-reporter"),
 *     read from the CLI's keystore outside the repository.
 * The secret is never logged, never written to disk by vigia, and never sent
 * anywhere but into the signing call. Only the public key is reported.
 */
export function loadSigner(cfg: Config): { signer: Keypair; source: string } {
  if (cfg.reporterSecret) {
    try {
      return { signer: Keypair.fromSecret(cfg.reporterSecret.trim()), source: "env VIGIA_REPORTER_SECRET" };
    } catch {
      throw new Error("VIGIA_REPORTER_SECRET is set but is not a valid Stellar secret seed (S...)");
    }
  }
  const alias = cfg.reporterIdentity!;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(alias)) throw new Error(`invalid identity alias: ${alias}`);
  let secret: string;
  try {
    secret = execFileSync("stellar", ["keys", "secret", alias], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    try {
      secret = execFileSync("stellar", ["keys", "show", alias], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch {
      throw new Error(
        `no reporter key: set VIGIA_REPORTER_SECRET, or create the Stellar CLI identity "${alias}" (stellar keys generate ${alias} --network testnet --fund)`,
      );
    }
  }
  return { signer: Keypair.fromSecret(secret.split(/\s+/).pop()!), source: `stellar CLI identity "${alias}"` };
}
