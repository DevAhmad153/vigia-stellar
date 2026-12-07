import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ArtifactError, ArtifactWatcher, diffArtifacts, resolveContract, type ResolvedContract } from "../src/artifacts.ts";

const ID_A = "CA3JFL65UKZYZJJAVL5NPDACTRV2V4GLOK4IDHSASF5OJU2BXXHMDYRM";
const ID_B = "CBJ7BFGQOZVIYSZSFWDAEG6QPXR2SYJUXUUTR3D7WRVFRTOQUNTF5Q3M";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

function project(entry: Record<string, unknown> | null): string {
  const dir = mkdtempSync(join(tmpdir(), "vigia-art-"));
  write(dir, entry);
  return dir;
}
function write(dir: string, entry: Record<string, unknown> | null) {
  const contracts = entry ? { oracle: { deployedAt: "2026-12-07T01:17:20.993Z", sourcePath: "./contracts/oracle", wasmPath: "./x.wasm", dependencies: [], resolvedDeployArgs: {}, ...entry } } : {};
  writeFileSync(join(dir, "caatinga.artifacts.json"), JSON.stringify({ project: "vigia", version: 2, networks: { testnet: { contracts, dependencyGraph: {} } } }));
}
const base = (o: Partial<ResolvedContract>): ResolvedContract => ({ name: "oracle", network: "testnet", contractId: ID_A, wasmHash: H1, deployedAt: "", history: [], ...o });

describe("resolveContract", () => {
  it("reads the contract ID and WASM hash through Caatinga's reader", async () => {
    const dir = project({ contractId: ID_A, wasmHash: H1 });
    const c = await resolveContract(dir, "testnet", "oracle");
    assert.equal(c.contractId, ID_A);
    assert.equal(c.wasmHash, H1);
  });
  it("explains what to do when the contract was never deployed", async () => {
    const dir = project(null);
    await assert.rejects(resolveContract(dir, "testnet", "oracle"), (e: Error) => e instanceof ArtifactError && /ctg deploy oracle/.test(e.message));
  });
  it("refuses an entry that is not a contract address", async () => {
    const dir = project({ contractId: "GABKJ2V5L3IQ3RAJZ6HJJ3L3GF5ZZMBKTAUIT63OJKLAE57YULLBYM4W", wasmHash: H1 });
    await assert.rejects(resolveContract(dir, "testnet", "oracle"), ArtifactError);
  });
});

describe("diffArtifacts", () => {
  it("same ID + new hash is an in-place upgrade", () => {
    assert.equal(diffArtifacts(base({}), base({ wasmHash: H2 }))?.kind, "upgrade");
  });
  it("new ID is a redeploy; an ID restored with reason rollback is a rollback", () => {
    assert.equal(diffArtifacts(base({}), base({ contractId: ID_B }))?.kind, "redeploy");
    const rolled = base({ contractId: ID_B, history: [{ contractId: ID_A, wasmHash: H1, deployedAt: "", supersededAt: "", reason: "rollback" }] });
    assert.equal(diffArtifacts(base({}), rolled)?.kind, "rollback");
  });
  it("no change is null", () => {
    assert.equal(diffArtifacts(base({}), base({})), null);
  });
});

describe("ArtifactWatcher", () => {
  it("picks up an upgrade written by ctg and keeps the last good value through a half-written file", async () => {
    const dir = project({ contractId: ID_A, wasmHash: H1 });
    const changes: string[] = [];
    const errors: string[] = [];
    const w = new ArtifactWatcher(dir, await resolveContract(dir, "testnet", "oracle"), (_n, c) => changes.push(c.kind), (e) => errors.push(e.message));

    writeFileSync(join(dir, "caatinga.artifacts.json"), "{ \"project\": ");
    assert.equal(await w.check(), null);
    assert.equal(w.current.wasmHash, H1, "kept the last good artifact");
    assert.equal(errors.length, 1);

    write(dir, { contractId: ID_A, wasmHash: H2 });
    assert.equal((await w.check())?.kind, "upgrade");
    assert.equal(w.current.wasmHash, H2);
    assert.deepEqual(changes, ["upgrade"]);
  });
});
