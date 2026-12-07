import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { readArtifacts } from "@caatinga/core";

/** What vigia needs from one contract's entry in caatinga.artifacts.json. */
export type ResolvedContract = {
  name: string;
  network: string;
  contractId: string;
  wasmHash: string;
  deployedAt: string;
  history: { contractId: string; wasmHash: string; deployedAt: string; supersededAt: string; reason?: string; upgradeType?: string }[];
};

export type ArtifactChange =
  | { kind: "upgrade"; title: string; detail: string } // same contract ID, new WASM: keep going
  | { kind: "redeploy"; title: string; detail: string } // new contract ID: retarget writes and indexing
  | { kind: "rollback"; title: string; detail: string }; // ID restored from history: retarget

export class ArtifactError extends Error {}

/** Load and validate one contract entry with Caatinga's own reader (schema-checked, migrates v1 files). */
export async function resolveContract(projectDir: string, network: string, name: string): Promise<ResolvedContract> {
  let artifacts;
  try {
    artifacts = await readArtifacts(projectDir);
  } catch (e) {
    throw new ArtifactError(`cannot read caatinga.artifacts.json in ${projectDir}: ${(e as Error).message}`);
  }
  const entry = artifacts.networks?.[network]?.contracts?.[name];
  if (!entry) {
    const known = Object.keys(artifacts.networks?.[network]?.contracts ?? {});
    throw new ArtifactError(
      `no "${name}" contract on "${network}" in caatinga.artifacts.json (found: ${known.join(", ") || "none"}). Run: npx ctg deploy ${name} --network ${network}`,
    );
  }
  if (!/^C[A-Z2-7]{55}$/.test(entry.contractId)) throw new ArtifactError(`artifact contractId is not a contract address: ${entry.contractId}`);
  if (!/^[0-9a-f]{64}$/.test(entry.wasmHash)) throw new ArtifactError(`artifact wasmHash is not a sha256 hex digest: ${entry.wasmHash}`);
  return {
    name,
    network,
    contractId: entry.contractId,
    wasmHash: entry.wasmHash,
    deployedAt: entry.deployedAt,
    history: (entry.history ?? []).map((h) => ({ ...h })),
  };
}

/** Explain how `next` differs from `prev`, using Caatinga's history to tell a rollback from a redeploy. */
export function diffArtifacts(prev: ResolvedContract, next: ResolvedContract): ArtifactChange | null {
  const short = (h: string) => `${h.slice(0, 8)}…${h.slice(-4)}`;
  if (prev.contractId === next.contractId) {
    if (prev.wasmHash === next.wasmHash) return null;
    return {
      kind: "upgrade",
      title: "In-place upgrade recorded by Caatinga",
      detail: `wasm ${short(prev.wasmHash)} → ${short(next.wasmHash)}, same contract ${short(next.contractId)}`,
    };
  }
  const last = next.history.at(-1);
  const reason = last && last.contractId === prev.contractId ? last.reason : undefined;
  if (reason === "rollback") {
    return { kind: "rollback", title: "Rollback recorded by Caatinga", detail: `${short(prev.contractId)} → ${short(next.contractId)}` };
  }
  return { kind: "redeploy", title: "New contract deployed", detail: `${short(prev.contractId)} → ${short(next.contractId)}` };
}

/**
 * Keeps the resolved contract current. Watches the artifacts file (debounced,
 * since editors and ctg write in several steps) with a slow poll as a fallback
 * for filesystems where fs.watch is unreliable. A file that fails to parse
 * mid-write is ignored and the last good value stays in use.
 */
export class ArtifactWatcher {
  current: ResolvedContract;
  readonly projectDir: string;
  #watcher?: FSWatcher;
  #timer?: NodeJS.Timeout;
  #poll?: NodeJS.Timeout;
  onChange: (next: ResolvedContract, change: ArtifactChange) => void;
  onError: (e: Error) => void;

  constructor(
    projectDir: string,
    initial: ResolvedContract,
    onChange: (next: ResolvedContract, change: ArtifactChange) => void,
    onError: (e: Error) => void,
  ) {
    this.projectDir = projectDir;
    this.current = initial;
    this.onChange = onChange;
    this.onError = onError;
  }

  start(pollMs = 5_000) {
    try {
      this.#watcher = watch(join(this.projectDir, "caatinga.artifacts.json"), () => this.#schedule());
    } catch (e) {
      this.onError(e as Error);
    }
    this.#poll = setInterval(() => this.check(), pollMs);
  }

  stop() {
    this.#watcher?.close();
    clearInterval(this.#poll);
    clearTimeout(this.#timer);
  }

  #schedule() {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.check(), 300);
  }

  async check(): Promise<ArtifactChange | null> {
    let next: ResolvedContract;
    try {
      next = await resolveContract(this.projectDir, this.current.network, this.current.name);
    } catch (e) {
      this.onError(e as Error);
      return null;
    }
    const change = diffArtifacts(this.current, next);
    this.current = next;
    if (change) this.onChange(next, change);
    return change;
  }
}
