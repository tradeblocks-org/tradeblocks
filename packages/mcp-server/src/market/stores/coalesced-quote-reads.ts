import { QuoteStore } from "./quote-store.ts";
import type { GreekColumn, QuoteRow } from "./types.ts";
import { extractRoot } from "../tickers/resolver.ts";

interface PendingRead {
  occTickers: string[];
  from: string;
  to: string;
  neededGreeks?: ReadonlyArray<GreekColumn>;
  resolve: (rows: Map<string, QuoteRow[]>) => void;
  reject: (error: unknown) => void;
}

/**
 * Merges the `readQuotes` calls of tasks that run side by side, so a day file
 * that several of them need is scanned once instead of once per task.
 *
 * Trades held for weeks overlap: replayed one by one, a block of 338 calendars
 * scanned 1,719 day files 10,933 times. A read is held until every running task
 * waits for one (or is done), then reads of the same underlying with overlapping
 * date ranges go out as one query. Each caller gets exactly the rows its own
 * call would have returned. Disjoint ranges are never merged: that would scan
 * days nobody asked for.
 */
export class CoalescedQuoteReads {
  readonly quote: QuoteStore;
  private readonly source: QuoteStore;
  private running = 0;
  private pending: PendingRead[] = [];

  constructor(source: QuoteStore) {
    this.source = source;
    // Everything but readQuotes stays the source store's own behaviour.
    this.quote = Object.create(source, {
      readQuotes: {
        value: (
          occTickers: string[],
          from: string,
          to: string,
          neededGreeks?: ReadonlyArray<GreekColumn>,
        ) =>
          new Promise<Map<string, QuoteRow[]>>((resolve, reject) => {
            this.pending.push({ occTickers, from, to, neededGreeks, resolve, reject });
            this.flushWhenAllWait();
          }),
      },
    }) as QuoteStore;
  }

  /** Run the tasks side by side; their reads through `quote` are merged. */
  async runAll<T>(tasks: ReadonlyArray<() => Promise<T>>): Promise<PromiseSettledResult<T>[]> {
    this.running += tasks.length;
    return Promise.allSettled(
      tasks.map(async (task) => {
        try {
          return await task();
        } finally {
          this.running--;
          this.flushWhenAllWait();
        }
      }),
    );
  }

  private flushWhenAllWait(): void {
    if (this.pending.length === 0 || this.pending.length < this.running) return;
    const reads = this.pending;
    this.pending = [];
    for (const group of this.overlapping(reads)) void this.read(group);
  }

  private overlapping(reads: PendingRead[]): PendingRead[][] {
    const byKey = new Map<string, PendingRead[]>();
    for (const read of reads) {
      // A batch over two underlyings is refused by the store; keep it on its own there.
      const underlyings = new Set(
        read.occTickers.map((t) => this.source.tickers.resolve(extractRoot(t))),
      );
      const key = JSON.stringify([[...underlyings].sort(), read.neededGreeks ?? null]);
      byKey.set(key, [...(byKey.get(key) ?? []), read]);
    }
    const groups: PendingRead[][] = [];
    for (const same of byKey.values()) {
      let end = "";
      for (const read of same.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))) {
        if (end !== "" && read.from <= end) groups[groups.length - 1].push(read);
        else groups.push([read]);
        if (read.to > end) end = read.to;
      }
    }
    return groups;
  }

  private async read(group: PendingRead[]): Promise<void> {
    if (group.length > 1) {
      try {
        const rows = await this.source.readQuotes(
          [...new Set(group.flatMap((r) => r.occTickers))],
          group[0].from,
          group.reduce((to, r) => (r.to > to ? r.to : to), group[0].to),
          group[0].neededGreeks,
        );
        for (const read of group) read.resolve(ownRows(rows, read));
        return;
      } catch {
        // One caller's unreadable day must not fail the others: read each on its own.
      }
    }
    for (const read of group) {
      await this.source
        .readQuotes(read.occTickers, read.from, read.to, read.neededGreeks)
        .then(read.resolve, read.reject);
    }
  }
}

function ownRows(rows: Map<string, QuoteRow[]>, read: PendingRead): Map<string, QuoteRow[]> {
  const own = new Map<string, QuoteRow[]>();
  for (const occ of read.occTickers) {
    const inRange = (rows.get(occ) ?? []).filter((q) => {
      const date = q.timestamp.slice(0, 10);
      return date >= read.from && date <= read.to;
    });
    if (inRange.length > 0) own.set(occ, inRange);
  }
  return own;
}
