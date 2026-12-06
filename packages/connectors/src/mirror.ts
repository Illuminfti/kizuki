export interface RecordHistory {
  readonly events: number;
  readonly withdrawn: boolean;
  readonly subject_sha256?: string;
}

export type RecordHistoryReader = (
  relpaths: readonly string[],
) => ReadonlyMap<string, RecordHistory> | Promise<ReadonlyMap<string, RecordHistory>>;

const HISTORY_CHUNK = 256;

export class EpochReader {
  readonly #epochs = new Map<string, number>();
  readonly #subjects = new Map<string, string>();

  constructor(private readonly read: RecordHistoryReader | undefined) {}

  async of(
    relpaths: readonly string[],
    index: number,
    hasIdentity: (relpath: string) => boolean,
  ): Promise<number> {
    if (this.read === undefined) return 0;
    const relpath = relpaths[index]!;
    if (!this.#epochs.has(relpath)) {
      const chunk = relpaths.slice(index, index + HISTORY_CHUNK);
      const found = await this.read(chunk);
      for (const item of chunk) {
        const history = found.get(item);
        if (history?.subject_sha256 !== undefined) this.#subjects.set(item, history.subject_sha256);
        this.#epochs.set(item, history !== undefined && (history.withdrawn || hasIdentity(item)) ? history.events : 0);
      }
    }
    return this.#epochs.get(relpath) ?? 0;
  }

  subjectOf(relpath: string): string | undefined {
    return this.#subjects.get(relpath);
  }
}

export interface MoveName {
  readonly relpath: string;
  readonly hash: string;
}

export function pairMoves(
  added: readonly (MoveName & { readonly size: number })[],
  gone: readonly MoveName[],
): Map<string, string> {
  const index = (items: readonly MoveName[]): Map<string, string[]> => {
    const byHash = new Map<string, string[]>();
    for (const item of items) {
      if (item.hash === "") continue;
      const list = byHash.get(item.hash) ?? [];
      list.push(item.relpath);
      byHash.set(item.hash, list);
    }
    return byHash;
  };
  const goneByHash = index(gone);
  const addedByHash = index(added.filter((item) => item.size !== 0));
  const moves = new Map<string, string>();
  for (const [hash, names] of addedByHash) {
    const origins = goneByHash.get(hash);
    if (names.length === 1 && origins?.length === 1) moves.set(names[0]!, origins[0]!);
  }
  return moves;
}
