import { CSI } from "./ansi";
import { createKeyStream, type Key } from "./keys";

export interface Terminal {
  readonly isTTY: boolean;
  size(): { cols: number; rows: number };
  draw(frame: string[]): void;
  onKeys(handler: (keys: Key[]) => void): () => void;
  onResize(handler: () => void): () => void;
  onClose(handler: (reason: CloseReason, error?: unknown) => void): () => void;
  enter(): void;
  leave(): void;
  suspend<T>(fn: () => T): T;
}
export interface SignalHost { on(event: string, listener: (...args: unknown[]) => void): void; off(event: string, listener: (...args: unknown[]) => void): void; }
export interface TerminalOptions { signals?: SignalHost | null; }

type RawInput = NodeJS.ReadStream & { setRawMode?: (raw: boolean) => unknown; isRaw?: boolean };

const ENTER = `${CSI}?1049h${CSI}?25l${CSI}2J${CSI}H${CSI}?2004h`;
const LEAVE = `${CSI}?2004l${CSI}?25h${CSI}?1049l`;
const SYNC_START = `${CSI}?2026h`, SYNC_END = `${CSI}?2026l`;
const FATAL_EVENTS = ["SIGINT", "SIGTERM", "SIGHUP", "uncaughtException", "unhandledRejection"] as const;
export type CloseReason = "end" | "close" | "error" | (typeof FATAL_EVENTS)[number];

export function createTerminal(
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: NodeJS.WriteStream = process.stdout,
  opts: TerminalOptions = {},
): Terminal {
  const input = stdin as RawInput;
  const isTTY = Boolean(stdin.isTTY && stdout.isTTY && typeof input.setRawMode === "function");
  let entered = false, priorRaw: boolean | null = null;
  const signalHost: SignalHost | null = opts.signals === undefined ? (process as unknown as SignalHost) : opts.signals;
  let uninstallSignals: (() => void) | null = null;
  let closeHandler: ((reason: CloseReason, error?: unknown) => void) | null = null;
  const ownsProcess = opts.signals === undefined;

  const restore = (): void => {
    if (!entered) return;
    entered = false;
    try { stdout.write(LEAVE); } catch { /* stream gone */ }
    if (typeof input.setRawMode === "function" && priorRaw !== null) {
      try { input.setRawMode(priorRaw); } catch { /* capability gone */ }
    }
    priorRaw = null;
    try { stdin.pause(); } catch { /* ignore */ }
    uninstallSignals?.();
    uninstallSignals = null;
  };

  const die = (reason: CloseReason, error?: unknown): void => {
    restore();
    if (closeHandler !== null) { closeHandler(reason, error); return; }
    if (!ownsProcess) return;
    if (reason === "uncaughtException" || reason === "unhandledRejection") {
      const err = error instanceof Error ? error : new Error(reason);
      process.nextTick(() => { throw err; });
      return;
    }
    process.exitCode = process.exitCode ?? 1;
    process.exit();
  };

  const installSignals = (): void => {
    if (signalHost === null) return;
    const handlers = FATAL_EVENTS.map((event) => {
      const handler = (...args: unknown[]): void => die(event, args[0]);
      signalHost.on(event, handler);
      return [event, handler] as const;
    });
    uninstallSignals = () => { for (const [event, handler] of handlers) signalHost.off(event, handler); };
  };

  return {
    isTTY,
    size: () => ({ cols: stdout.columns > 0 ? stdout.columns : 80, rows: stdout.rows > 0 ? stdout.rows : 24 }),
    draw(frame) { stdout.write(`${SYNC_START}${CSI}H${frame.map((line) => `${line}${CSI}K`).join("\r\n")}${SYNC_END}`); },
    onKeys(handler) {
      const stream = createKeyStream();
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      const listener = (chunk: Uint8Array | string): void => {
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        const keys = stream.push(chunk);
        if (keys.length > 0) handler(keys);
        if (stream.needsFlush()) flushTimer = setTimeout(() => { flushTimer = undefined; const flushed = stream.flush(); if (flushed.length > 0) handler(flushed); }, 25);
      };
      stdin.on("data", listener);
      return () => { stdin.off("data", listener); if (flushTimer !== undefined) clearTimeout(flushTimer); stream.end(); };
    },
    onResize(handler) { stdout.on("resize", handler); return () => { stdout.off("resize", handler); }; },
    onClose(handler) {
      closeHandler = handler;
      const listeners = (["end", "close", "error"] as const).map((ev) => { const fn = (): void => handler(ev); stdin.on(ev, fn); return [ev, fn] as const; });
      return () => { closeHandler = null; for (const [ev, fn] of listeners) stdin.off(ev, fn); };
    },
    enter() {
      if (entered) return;
      entered = true;
      priorRaw = typeof input.isRaw === "boolean" ? input.isRaw : false;
      input.setRawMode?.(true);
      stdin.resume();
      stdout.write(ENTER);
      installSignals();
    },
    leave: restore,
    suspend(fn) { this.leave(); try { return fn(); } finally { this.enter(); } },
  };
}
