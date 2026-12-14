import type { Api, TelegramClient, utils as Utils } from "telegram";
import type { Dialog } from "telegram/tl/custom/dialog.js";
import type { StringSession } from "telegram/sessions/index.js";
import { TelegramConnectorError, redactedCause, telegramError } from "./api";
import type { AppCredentials, DataCenter, MessagesQuery, PeerType, SignInFlow, TelegramApi, TelegramApiFactory, TelegramDialog, TelegramMessage, TelegramUser } from "./api";
import { classify, guarded, isRefusedCredential } from "./guard";
import type { ProviderErrors } from "./guard";
import { TELEGRAM_CONNECTOR_VERSION } from "./map";
import { describeMedia } from "./media";

const MAX_PAGE = 500;
/** Outlasts gramjs's 3x10s connection attempts while undercutting the host's 60s deadline. */
export const ANSWER_DEADLINE_MS = 45_000;

/** Races a single-shot request against a deadline, abandoning the client on timeout. */
export async function answeredWithin<T>(
  work: Promise<T>,
  ms: number,
  abandon: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abandon();
      reject(telegramError("unreachable", `telegram did not answer within ${Math.ceil(ms / 1000)}s`));
    }, ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

interface Runtime extends ProviderErrors {
  client: TelegramClient;
  session: StringSession;
  utils: typeof Utils;
  logOutRequest: () => Api.AnyRequest;
  stateRequest: () => Api.AnyRequest;
}

/** Lazy gramjs adapter so offline fixtures and registry loads never import MTProto code. */
class RealTelegramApi implements TelegramApi {
  readonly #session: string;
  readonly #credentials: AppCredentials;
  readonly #dataCenter: DataCenter | undefined;
  #runtime: Runtime | null = null;

  constructor(session: string, credentials: AppCredentials, dataCenter?: DataCenter) {
    this.#session = session;
    this.#credentials = credentials;
    this.#dataCenter = dataCenter;
  }

  async connect(): Promise<void> {
    if ((await this.#run((r) => r.client.connect())) === false) {
      throw telegramError("unreachable", "telegram is unreachable");
    }
  }

  async disconnect(): Promise<void> {
    if (this.#runtime === null) return;
    // `destroy` closes the socket and stops gramjs's background keep-alive loop.
    await this.#exec(this.#runtime, () => this.#runtime!.client.destroy(), false);
  }

  async isAuthorized(): Promise<boolean> {
    try {
      await this.#run((r) => r.client.invoke(r.stateRequest()));
      return true;
    } catch (error) {
      // Only explicit provider revocation answers false; transport faults propagate.
      if (error instanceof TelegramConnectorError && error.code === "unauthenticated") return false;
      throw error;
    }
  }

  async start(flow: SignInFlow): Promise<void> {
    const runtime = await this.#load();
    const refusal: { error: TelegramConnectorError | null } = { error: null };
    try {
      await this.#exec(
        runtime,
        () =>
          runtime.client.start({
            phoneNumber: flow.phone,
            phoneCode: () => flow.code(),
            password: (hint) => flow.password(hint),
            // Never auto-register an unknown phone number.
            firstAndLastNames: () => {
              refusal.error = telegramError(
                "sign_in_aborted",
                "that number has no telegram account; this connector signs in to one, it never creates one",
              );
              throw refusal.error;
            },
            onError: (error) => askOrEnd(error, flow, refusal, runtime),
          }),
        false,
      );
    } catch (error) {
      throw refusal.error ?? error;
    }
  }

  async me(): Promise<TelegramUser> {
    const me = await this.#run((r) => r.client.getMe(false));
    return {
      id: me.id.toString(),
      ...(me.username === undefined ? {} : { username: me.username }),
      ...(me.firstName === undefined ? {} : { first_name: me.firstName }),
      ...(me.lastName === undefined ? {} : { last_name: me.lastName }),
      bot: me.bot === true,
    };
  }

  saveSession(): string {
    if (this.#runtime === null) {
      throw telegramError("missing_session", "no client is running; connect first");
    }
    return this.#runtime.session.save();
  }

  async *dialogs(limit: number): AsyncGenerator<TelegramDialog> {
    const runtime = await this.#load();
    yield* guarded(() => runtime.client.iterDialogs({ limit }), (d) => mapDialog(d, runtime), runtime);
  }

  async *messages(peer_id: string, query: MessagesQuery): AsyncGenerator<TelegramMessage> {
    const runtime = await this.#load();
    yield* guarded(
      () =>
        // Reverse mode makes minId exclusive and returns ascending message ids.
        runtime.client.iterMessages(peer_id, {
          reverse: true,
          offsetId: query.min_id,
          minId: query.min_id,
          maxId: query.max_id ?? 0,
          limit: Math.min(query.limit, MAX_PAGE),
          waitTime: 1,
        }),
      (message) => mapMessageRecord(message, peer_id, runtime),
      runtime,
    );
  }

  async logOut(): Promise<void> {
    await this.#run((r) => r.client.invoke(r.logOutRequest()));
  }

  async #load(): Promise<Runtime> {
    if (this.#runtime !== null) return this.#runtime;
    try {
      this.#runtime = await this.#build();
    } catch (error) {
      throw telegramError("unreachable", "the telegram client could not be started", {
        cause: redactedCause(error),
      });
    }
    return this.#runtime;
  }

  async #build(): Promise<Runtime> {
    const [library, sessions, logging, failures] = await Promise.all([
      import("telegram"),
      import("telegram/sessions/index.js"),
      import("telegram/extensions/Logger.js"),
      import("telegram/errors/index.js"),
    ]);
    const session = new sessions.StringSession(this.#session);
    // Stored sessions carry their own DC; only a fresh login targets a test DC.
    if (this.#session === "" && this.#dataCenter !== undefined) {
      session.setDC(this.#dataCenter.id, this.#dataCenter.address, this.#dataCenter.port);
    }
    const client = new library.TelegramClient(
      session,
      this.#credentials.api_id,
      this.#credentials.api_hash,
      {
        connectionRetries: 3,
        requestRetries: 3,
        timeout: 10,
        autoReconnect: false,
        floodSleepThreshold: 0,
        useWSS: false,
        deviceModel: "Kizuki",
        appVersion: TELEGRAM_CONNECTOR_VERSION,
        langCode: "en",
        systemLangCode: "en",
        baseLogger: new library.Logger(logging.LogLevel.NONE),
      },
    );
    return {
      client,
      session,
      utils: library.utils,
      isFloodWait: (error): error is { seconds: number } => error instanceof failures.FloodWaitError,
      isRpcError: (error): error is { errorMessage: string } => error instanceof failures.RPCError,
      logOutRequest: () => new library.Api.auth.LogOut(),
      stateRequest: () => new library.Api.updates.GetState(),
    };
  }

  async #run<T>(operation: (runtime: Runtime) => Promise<T>): Promise<T> {
    const runtime = await this.#load();
    return this.#exec(runtime, () => operation(runtime), true);
  }

  async #exec<T>(runtime: Runtime, operation: () => Promise<T>, timed: boolean): Promise<T> {
    try {
      const work = operation();
      return await (timed
        ? answeredWithin(work, ANSWER_DEADLINE_MS, () => {
            runtime.client.destroy().catch(() => undefined);
          })
        : work);
    } catch (error) {
      throw classify(error, runtime);
    }
  }
}

export const createRealApi: TelegramApiFactory = (session, credentials, dataCenter) =>
  new RealTelegramApi(session, credentials, dataCenter);

/** Prompts again only for refused credentials; records and aborts on any other error. */
async function askOrEnd(
  error: unknown,
  flow: SignInFlow,
  refusal: { error: TelegramConnectorError | null },
  runtime: Runtime,
): Promise<boolean> {
  if (refusal.error !== null) return true;
  if (runtime.isRpcError(error) && isRefusedCredential(error.errorMessage)) {
    return flow.onError(error.errorMessage);
  }
  refusal.error = classify(error, runtime);
  return true;
}

function mapDialog(dialog: Dialog, runtime: Runtime): TelegramDialog | null {
  if (dialog.entity === undefined) return null;
  // Megagroups set both isGroup and isChannel; drop unknown peer classes (e.g. secret chats).
  const peerType: PeerType | null = dialog.isUser ? "user" : dialog.isGroup ? "group" : dialog.isChannel ? "channel" : null;
  if (peerType === null) return null;
  return {
    peer_id: runtime.utils.getPeerId(dialog.entity, true),
    peer_type: peerType,
    title: runtime.utils.getDisplayName(dialog.entity),
    top_message_id: dialog.message?.id ?? 0,
  };
}

function mapMessageRecord(
  message: Api.Message | Api.MessageService,
  peer_id: string,
  runtime: Runtime,
): TelegramMessage | null {
  if (typeof message.id !== "number") return null;
  const record: TelegramMessage = {
    peer_id,
    id: message.id,
    date: message.date,
    text: typeof message.message === "string" ? message.message : "",
    out: message.out === true,
    service: message.className === "MessageService",
  };
  const from = peerReference(message.fromId, runtime);
  if (from !== null) {
    record.from = message.sender === undefined ? from : { ...from, display: runtime.utils.getDisplayName(message.sender) };
  }
  if (typeof message.postAuthor === "string") record.post_author = message.postAuthor;
  if (typeof message.replyToMsgId === "number") record.reply_to = message.replyToMsgId;
  if (message.fwdFrom !== undefined) {
    const fwd = message.fwdFrom;
    const origin = peerReference(fwd.fromId, runtime);
    record.forward_from = {
      ...(origin === null ? {} : { id: origin.id }),
      ...(typeof fwd.fromName === "string" ? { name: fwd.fromName } : {}),
      ...(typeof fwd.date === "number" ? { date: fwd.date } : {}),
    };
  }
  if (typeof message.editDate === "number") record.edit_date = message.editDate;
  if (message.groupedId !== undefined) record.grouped_id = message.groupedId.toString();
  const media = describeMedia(message.media);
  if (media.attachment !== null) record.attachment = media.attachment;
  if (media.kind !== null) record.media_kind = media.kind;
  return record;
}

function peerReference(peer: unknown, runtime: Runtime): { id: string; display: string; kind: "user" | "chat" } | null {
  if (peer === null || peer === undefined) return null;
  try {
    const id = runtime.utils.getPeerId(peer as Parameters<typeof runtime.utils.getPeerId>[0], true);
    return { id, display: id, kind: id.startsWith("-") ? "chat" : "user" };
  } catch {
    return null;
  }
}
