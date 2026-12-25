import { describe, expect, it, jest } from "@jest/globals";
import { createMarketStores } from "tradeblocks-mcp/market/stores";
import type { QuoteRow } from "tradeblocks-mcp/market/stores/types";
import { CoalescedQuoteReads } from "../../../../src/market/stores/coalesced-quote-reads.ts";
import { buildStoreFixture } from "../../../fixtures/market-stores/build-fixture.ts";

const A = "SPXW250117C05000000";
const B = "SPXW250117P05000000";
const DAYS = ["2025-01-06", "2025-01-07", "2025-01-08", "2025-01-13"];
const row = (occ_ticker: string, date: string): QuoteRow => ({
  occ_ticker,
  timestamp: `${date} 10:00`,
  bid: 1,
  ask: 2,
});

type Quotes = ReturnType<typeof createMarketStores>["quote"];

async function withStore(
  run: (ctx: { store: Quotes; reads: jest.MockedFunction<Quotes["readQuotes"]> }) => Promise<void>,
): Promise<void> {
  const fixture = await buildStoreFixture({ parquetMode: true });
  try {
    const real = createMarketStores(fixture.ctx).quote;
    for (const day of DAYS) await real.writeQuotes("SPX", day, [row(A, day), row(B, day)]);
    // The factory's stores are frozen, so the reads are counted on a view of the store.
    const reads = jest.fn<Quotes["readQuotes"]>((...args) => real.readQuotes(...args));
    await run({ store: Object.create(real, { readQuotes: { value: reads } }) as Quotes, reads });
  } finally {
    fixture.cleanup();
  }
}

type Read = [string[], string, string];
const runReads = (store: CoalescedQuoteReads, reads: Read[]) =>
  store.runAll(reads.map((r) => () => store.quote.readQuotes(...r)));

describe("CoalescedQuoteReads", () => {
  it("reads overlapping ranges once and gives each caller exactly its own rows", async () => {
    await withStore(async ({ store, reads }) => {
      const calls: Read[] = [
        [[A], "2025-01-06", "2025-01-07"],
        [[A, B], "2025-01-07", "2025-01-08"],
        [["SPXW250117C09999000"], "2025-01-07", "2025-01-07"],
      ];
      const alone = await Promise.all(calls.map((c) => store.readQuotes(...c)));
      reads.mockClear();
      const merged = await runReads(new CoalescedQuoteReads(store), calls);
      expect(merged.map((r) => (r.status === "fulfilled" ? r.value : r.reason))).toEqual(alone);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(reads.mock.calls[0].slice(1, 3)).toEqual(["2025-01-06", "2025-01-08"]);
    });
  });

  it("keeps disjoint ranges and other greek selections apart", async () => {
    await withStore(async ({ store, reads }) => {
      const merger = new CoalescedQuoteReads(store);
      await merger.runAll([
        () => merger.quote.readQuotes([A], "2025-01-06", "2025-01-07"),
        () => merger.quote.readQuotes([A], "2025-01-13", "2025-01-13"),
        () => merger.quote.readQuotes([A], "2025-01-06", "2025-01-07", []),
      ]);
      expect(reads).toHaveBeenCalledTimes(3);
    });
  });

  it("does not wait for tasks that finish or fail without reading, and serves later reads", async () => {
    await withStore(async ({ store }) => {
      const merger = new CoalescedQuoteReads(store);
      const results = await merger.runAll<number>([
        async () => {
          throw new Error("no legs");
        },
        async () => 0,
        async () => {
          const first = await merger.quote.readQuotes([A], "2025-01-06", "2025-01-06");
          const second = await merger.quote.readQuotes([B], "2025-01-07", "2025-01-08");
          return first.get(A)!.length + second.get(B)!.length;
        },
      ]);
      expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
      expect((results[2] as PromiseFulfilledResult<number>).value).toBe(3);
    });
  });

  it("falls back to single reads when a merged read fails, so one bad range fails alone", async () => {
    await withStore(async ({ store, reads }) => {
      const read = reads.getMockImplementation()!;
      reads.mockImplementation(async (occs, ...range) => {
        if (occs.includes(B)) throw new Error("unreadable");
        return read(occs, ...range);
      });
      const [good, bad] = await runReads(new CoalescedQuoteReads(store), [
        [[A], "2025-01-06", "2025-01-07"],
        [[B], "2025-01-07", "2025-01-08"],
      ]);
      expect(good.status === "fulfilled" && good.value.get(A)).toHaveLength(2);
      expect(bad.status === "rejected" && String(bad.reason)).toContain("unreadable");
    });
  });
});
