import { ByteQueue } from "../transport";
import type { ImapConn, ImapDialer } from "../transport";
import type { FakeImapServer } from "./fake-imap";

/** Wires `FakeImapServer` to the production `ImapDialer` seam without a socket. */
export function memoryDialer(server: FakeImapServer): ImapDialer {
  return async (): Promise<ImapConn> => {
    const queue = new ByteQueue([server.greeting()]);
    return {
      async send(bytes: Uint8Array): Promise<void> {
        if (queue.isEnded) return;
        const responses = server.feed(bytes);
        const delay = server.takeDelay();
        const flush = (): void => {
          for (const response of responses) queue.push(response);
        };
        if (delay > 0) setTimeout(flush, delay);
        else flush();
      },
      receive: () => queue.receive(),
      close: () => queue.end(),
    };
  };
}
