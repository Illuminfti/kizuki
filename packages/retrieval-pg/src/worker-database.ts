import { MessageChannel, Worker } from "node:worker_threads";
import { PortError } from "@kizuki/core";
import { openNativeDatabase } from "./assets";
import type { NativeRetrievalDb } from "./assets";
import {
  EMBEDDED_SQL_WORKER,
  type NativeMethodName,
  type Reply,
  type Request,
} from "./worker-entry";

export interface SqlQueryResult<T = Record<string, unknown>> {
  readonly rows: T[];
}

export interface SqlExecutor {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<SqlQueryResult<T>>;
  exec(sql: string): Promise<void>;
}

export interface SqlDatabase extends SqlExecutor {
  transaction<T>(work: (tx: SqlExecutor) => Promise<T>, beforeCommit?: () => void): Promise<T>;
  close(disposeAssets?: boolean): Promise<void>;
}

export interface NativeBackend {
  readonly db: SqlDatabase;
  call<T>(op: NativeMethodName, ...args: unknown[]): Promise<T>;
  close(): Promise<void>;
}

export function openDirectBackend(directory: string): NativeBackend {
  const native: NativeRetrievalDb = openNativeDatabase(directory);
  const call = async <T>(op: NativeMethodName, ...args: unknown[]): Promise<T> => {
    if (op === "migratedFromPglite") return native.migratedFromPglite as unknown as T;
    const fn = native[op] as (...params: unknown[]) => unknown;
    return fn.apply(native, args) as T;
  };
  const sql: SqlExecutor = {
    query: <T = Record<string, unknown>>(statement: string, params?: readonly unknown[]) =>
      call<SqlQueryResult<T>>("queryRows", statement, params ?? []),
    exec: (statement: string) => call<void>("execSql", statement),
  };
  const db: SqlDatabase = {
    ...sql,
    async transaction<T>(work: (tx: SqlExecutor) => Promise<T>, beforeCommit?: () => void): Promise<T> {
      native.beginImmediate();
      try {
        const result = await work(sql);
        beforeCommit?.();
        native.commit();
        return result;
      } catch (error) {
        native.rollback();
        throw error;
      }
    },
    async close(): Promise<void> {
      native.close();
    },
  };
  return {
    db,
    call,
    async close(): Promise<void> {
      native.close();
    },
  };
}

/** Only the daemon uses a worker so disk IO never stalls its HTTP listener. */
export function openWorkerBackend(directory: string): NativeBackend {
  const { port1: channel, port2 } = new MessageChannel();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { kind: EMBEDDED_SQL_WORKER, directory, channel: port2 },
    transferList: [port2],
  });
  let next = 0;
  let stopped = false;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const unavailable = () => new PortError("unavailable", "embedded SQL worker is unavailable", false);
  const stop = () => {
    stopped = true;
    channel.close();
    for (const entry of pending.values()) entry.reject(unavailable());
    pending.clear();
  };
  worker.on("error", stop);
  worker.on("exit", stop);
  channel.on("message", (reply: Reply) => {
    const entry = pending.get(reply.id);
    if (entry === undefined) return;
    pending.delete(reply.id);
    if (reply.ok) {
      entry.resolve(reply.result);
    } else if (reply.portError !== undefined) {
      entry.reject(
        new PortError(reply.portError.code, reply.portError.message, reply.portError.retryable),
      );
    } else {
      entry.reject(unavailable());
    }
  });

  function send<T>(request: Request): Promise<T> {
    if (stopped) return Promise.reject(unavailable());
    const id = ++next;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      try {
        channel.postMessage({ id, request });
      } catch {
        pending.delete(id);
        reject(unavailable());
      }
    });
  }

  const call = <T>(op: NativeMethodName, ...args: unknown[]): Promise<T> =>
    send<T>({ method: "call", op, args });

  const sql: SqlExecutor = {
    query: <T = Record<string, unknown>>(statement: string, params?: readonly unknown[]) =>
      call<SqlQueryResult<T>>("queryRows", statement, params ?? []),
    exec: (statement: string) => call<void>("execSql", statement),
  };

  const close = async (): Promise<void> => {
    try {
      if (!stopped) await send<void>({ method: "close" });
    } finally {
      await worker.terminate();
    }
  };

  const db: SqlDatabase = {
    ...sql,
    async transaction<T>(work: (tx: SqlExecutor) => Promise<T>, beforeCommit?: () => void): Promise<T> {
      await call<void>("beginImmediate");
      try {
        const result = await work(sql);
        beforeCommit?.();
        await call<void>("commit");
        return result;
      } catch (error) {
        await call<void>("rollback").catch(() => {});
        throw error;
      }
    },
    close,
  };

  return { db, call, close };
}

export function openWorkerDatabase(directory: string): SqlDatabase {
  return openWorkerBackend(directory).db;
}
