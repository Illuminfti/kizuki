import { KizukiError } from "@kizuki/core";

export interface ImapConn {
  send(bytes: Uint8Array): Promise<void>;
  receive(): Promise<Uint8Array | null>;
  close(): void;
}

export interface DialOptions {
  timeoutMs: number;
  /** Trust anchor for loopback transport tests only; never set by owner state. */
  ca?: string;
}

export type ImapDialer = (host: string, port: number, opts: DialOptions) => Promise<ImapConn>;

export interface PeerCertificate {
  subjectaltname?: string;
  subject?: { CN?: string };
}

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

function dnsMatches(pattern: string, host: string): boolean {
  const candidate = pattern.toLowerCase();
  const target = host.toLowerCase().replace(/\.$/, "");
  if (!candidate.startsWith("*.")) return candidate === target;
  // Wildcard covers exactly one leftmost label.
  const suffix = candidate.slice(2);
  const sep = target.indexOf(".");
  return sep !== -1 && suffix.length > 0 && target.slice(sep + 1) === suffix;
}

/** RFC 6125 hostname check; Bun does not fail handshakes on CN/SAN mismatch. */
export function hostnameMatches(host: string, cert: PeerCertificate): boolean {
  const entries = (cert.subjectaltname ?? "").split(",").map((e) => e.trim()).filter(Boolean);
  if (IPV4.test(host) || host.includes(":")) {
    return entries.some(
      (e) => e.toLowerCase().startsWith("ip address:") && e.slice(11).trim() === host,
    );
  }
  if (entries.length > 0) {
    return entries.some(
      (e) => e.toLowerCase().startsWith("dns:") && dnsMatches(e.slice(4).trim(), host),
    );
  }
  return cert.subject?.CN !== undefined && dnsMatches(cert.subject.CN, host);
}

export class ByteQueue {
  private readonly chunks: Uint8Array[];
  private readonly waiters: ((chunk: Uint8Array | null) => void)[] = [];
  private ended = false;

  constructor(initial: Uint8Array[] = []) {
    this.chunks = [...initial];
  }

  get isEnded(): boolean {
    return this.ended;
  }

  push(chunk: Uint8Array): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter(chunk);
    else this.chunks.push(chunk);
  }

  end(): void {
    this.ended = true;
    while (this.waiters.length > 0) this.waiters.shift()?.(null);
  }

  async receive(): Promise<Uint8Array | null> {
    const chunk = this.chunks.shift();
    if (chunk !== undefined) return chunk;
    if (this.ended) return null;
    return new Promise<Uint8Array | null>((resolve) => {
      this.waiters.push(resolve);
    });
  }
}

class QueueConn extends ByteQueue implements ImapConn {
  private writer: ((bytes: Uint8Array) => void) | null = null;
  private closer: (() => void) | null = null;

  attach(writer: (bytes: Uint8Array) => void, closer: () => void): void {
    this.writer = writer;
    this.closer = closer;
  }

  async send(bytes: Uint8Array): Promise<void> {
    if (this.writer === null) throw new KizukiError("unreachable", "connection is not writable");
    this.writer(bytes);
  }

  close(): void {
    this.end();
    this.closer?.();
    this.closer = null;
    this.writer = null;
  }
}

const errorReason = (error: { code?: string; message: string }): string => error.code ?? error.message;
const tlsFailure = (detail: string): KizukiError => new KizukiError("unreachable", `tls: ${detail}`);

/**
 * Single TLS socket in this package. Bun surfaces rejected certificates via
 * `authorizationError` while still invoking handshake, so this gate enforces
 * both trust and hostname match before resolving.
 */
export const dialTls: ImapDialer = async (host, port, opts) => {
  const conn = new QueueConn();
  return new Promise<ImapConn>((resolve, reject) => {
    let settled = false;
    const fail = (error: KizukiError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.close();
      reject(error);
    };
    const timer = setTimeout(() => fail(new KizukiError("unreachable", "connect timed out")), opts.timeoutMs);

    Bun.connect({
      hostname: host,
      port,
      tls: { serverName: host, rejectUnauthorized: true, ...(opts.ca !== undefined ? { ca: opts.ca } : {}) },
      socket: {
        open(socket) {
          conn.attach((bytes) => { socket.write(bytes); }, () => { socket.end(); });
        },
        handshake(socket, _success, authorizationError) {
          if (authorizationError !== null && authorizationError !== undefined) {
            fail(tlsFailure(errorReason(authorizationError as { code?: string; message: string })));
            return;
          }
          if (!hostnameMatches(host, socket.getPeerCertificate() as PeerCertificate)) {
            fail(tlsFailure("certificate does not match host"));
            return;
          }
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(conn);
        },
        data(_socket, buffer) { conn.push(new Uint8Array(buffer)); },
        close() { conn.end(); },
        end() { conn.end(); },
        error(_socket, error) { fail(tlsFailure(errorReason(error as { code?: string; message: string }))); },
        connectError(_socket, error) {
          fail(new KizukiError("unreachable", `connect failed: ${errorReason(error as { code?: string; message: string })}`));
        },
      },
    }).catch((error: unknown) => {
      fail(new KizukiError("unreachable", `connect failed: ${error instanceof Error ? error.message : String(error)}`));
    });
  });
};
