import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createState, reduce, type Signal } from "../public/state.js";

/**
 * One stream of typed signals drives everything observable: structured logs,
 * the dashboard (via SSE), the server-side snapshot, and an optional JSONL
 * recording that the demo film replays.
 */
export class Bus extends EventEmitter {
  state = createState();
  #record?: string;

  constructor(recordPath?: string) {
    super();
    this.setMaxListeners(100);
    if (recordPath) {
      mkdirSync(dirname(recordPath), { recursive: true });
      this.#record = recordPath;
    }
  }

  emitSignal(type: Signal["type"], data: Record<string, unknown> = {}) {
    const signal = { type, at: Date.now(), data } as Signal;
    reduce(this.state, signal);
    if (this.#record) appendFileSync(this.#record, JSON.stringify(signal) + "\n");
    if (type !== "metrics") {
      const { level: _l, ...rest } = data;
      const level = type === "log" ? (data.level as string) : "info";
      process.stdout.write(JSON.stringify({ t: new Date(signal.at).toISOString(), level, signal: type, ...rest }) + "\n");
    }
    this.emit("signal", signal);
  }

  log(level: "info" | "warn" | "error", msg: string, extra: Record<string, unknown> = {}) {
    this.emitSignal("log", { level, msg, ...extra });
  }
}
