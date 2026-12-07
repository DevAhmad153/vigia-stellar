import {
  Account,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc,
  scValToNative,
  type xdr,
} from "@stellar/stellar-sdk";
import type { Bus } from "./bus.ts";
import { ClassifiedError, type CircuitBreaker, withRetry } from "./retry.ts";

export type SubmitResult =
  | { status: "SUCCESS"; hash: string; ledger: number; returnValue: unknown }
  | { status: "FAILED"; hash: string; ledger: number; code: string }
  | { status: "EXPIRED"; hash: string };

/**
 * Soroban RPC access with retries, a shared circuit breaker, and every retry
 * reported on the bus. Contract IDs are passed in per call: this module never
 * decides which contract to talk to.
 */
export class Chain {
  readonly server: rpc.Server;
  readonly passphrase: string;
  readonly bus: Bus;
  readonly breaker: CircuitBreaker;
  readonly attempts: number;

  constructor(rpcUrl: string, passphrase: string, bus: Bus, breaker: CircuitBreaker, attempts = 4) {
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://"), timeout: 20_000 });
    this.passphrase = passphrase;
    this.bus = bus;
    this.breaker = breaker;
    this.attempts = attempts;
  }

  retry<T>(scope: string, fn: () => Promise<T>, attempts = this.attempts): Promise<T> {
    return withRetry(fn, {
      attempts,
      breaker: this.breaker,
      onRetry: ({ attempt, delayMs, error }) =>
        this.bus.emitSignal("retry", { scope, attempt, delayMs, kind: error.kind, code: error.code, message: error.message }),
    });
  }

  async latestLedger(): Promise<number> {
    return (await this.retry("getLatestLedger", () => this.server.getLatestLedger())).sequence;
  }

  /** The WASM hash the network is actually running for `contractId` (read from the instance ledger entry). */
  async wasmHashOnChain(contractId: string): Promise<string> {
    const key = new Contract(contractId).getFootprint();
    const res = await this.retry("getLedgerEntries", () => this.server.getLedgerEntries(key));
    const entry = res.entries[0];
    if (!entry) throw new ClassifiedError("permanent", `contract ${contractId} not found on the network`, "contract-missing");
    const exe = entry.val.contractData().val().instance().executable();
    return exe.wasmHash().toString("hex");
  }

  /** Simulate a call and decode its return value. Read-only: nothing is signed or sent. */
  async read(contractId: string, method: string, args: xdr.ScVal[], sourcePublicKey: string): Promise<unknown> {
    const tx = new TransactionBuilder(new Account(sourcePublicKey, "0"), { fee: "100", networkPassphrase: this.passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.retry(`simulate ${method}`, () => this.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    return sim.result ? scValToNative(sim.result.retval) : undefined;
  }

  /**
   * Build, simulate, sign and send one contract call. `beforeSend` runs after
   * signing and before the network sees the transaction, so the caller can
   * persist the hash: if the process dies right after sending, a restart can
   * look the transaction up instead of blindly sending a second one.
   */
  async send(
    contractId: string,
    signer: Keypair,
    method: string,
    args: xdr.ScVal[],
    timeoutSec: number,
    beforeSend: (hash: string, maxTime: number) => void,
  ): Promise<{ hash: string; maxTime: number }> {
    const account = await this.retry("getAccount", () => this.server.getAccount(signer.publicKey()));
    const tx = new TransactionBuilder(account, { fee: "10000", networkPassphrase: this.passphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(timeoutSec)
      .build();
    const prepared = await this.retry("prepareTransaction", () => this.server.prepareTransaction(tx));
    prepared.sign(signer);
    const hash = prepared.hash().toString("hex");
    const maxTime = Number(prepared.timeBounds?.maxTime ?? 0);
    beforeSend(hash, maxTime);

    // Re-sending the same signed envelope is safe: the network answers DUPLICATE.
    const sent = await this.retry("sendTransaction", async () => {
      const r = await this.server.sendTransaction(prepared);
      if (r.status === "TRY_AGAIN_LATER") throw new ClassifiedError("transient", "RPC asked us to try again later", "TRY_AGAIN_LATER");
      return r;
    });
    if (sent.status === "ERROR") {
      let code = "txError";
      try {
        code = sent.errorResult?.result().switch().name ?? code;
      } catch {
        /* keep the generic code */
      }
      throw new Error(code);
    }
    return { hash, maxTime };
  }

  /** Follow a transaction to a final state. A transaction that is not found after its time bound can never land. */
  async waitFor(hash: string, maxTime: number): Promise<SubmitResult> {
    for (;;) {
      const r = await this.retry("getTransaction", () => this.server.getTransaction(hash), 6);
      if (r.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { status: "SUCCESS", hash, ledger: r.ledger, returnValue: r.returnValue ? scValToNative(r.returnValue) : undefined };
      }
      if (r.status === rpc.Api.GetTransactionStatus.FAILED) {
        let code = "txFailed";
        try {
          const res = r.resultXdr.result();
          code = res.switch().name;
          const op = res.results()?.[0]?.tr()?.invokeHostFunctionResult()?.switch()?.name;
          if (op) code = op;
        } catch {
          /* keep the generic code */
        }
        return { status: "FAILED", hash, ledger: r.ledger, code };
      }
      if (maxTime && Date.now() / 1000 > maxTime + 10) return { status: "EXPIRED", hash };
      await new Promise((res) => setTimeout(res, 1_500));
    }
  }

  getEvents(req: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse> {
    return this.retry("getEvents", () => this.server.getEvents(req));
  }
}
