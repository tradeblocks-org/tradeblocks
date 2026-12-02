/**
 * ParquetQuoteStore.writeQuotes validity and XNYS calendar-closure guard tests.
 *
 * Verifies the write-side boundary contract:
 *   - Keeps normal quotes, locked quotes, and valid zero-bid OTM quotes (bid === 0, ask > 0).
 *   - Drops non-finite bid/ask, negative bid, non-positive ask (including 0/0), and crossed quotes.
 *   - Skips all-invalid batches without creating or mutating an existing partition.
 *   - Rejects weekends, XNYS full-day holidays within the bounded calendar, and malformed dates,
 *     while allowing out-of-horizon ISO dates (RangeError pass-through).
 *   - Preserves merge-on-write retention and exact PartitionQualityCounts inside
 *     runPartitionCommitAttempt for both fresh and merged partial-filter writes.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FilePartitionCommitStore,
  ParquetQuoteStore,
  runPartitionCommitAttempt,
} from "../../../../src/test-exports.ts";
import {
  buildStoreFixture,
  type FixtureHandle,
} from "../../../fixtures/market-stores/build-fixture.ts";
import type { QuoteRow } from "../../../../src/market/stores/types.ts";

const TICKER_A = "SPXW260702C05000000";
const TICKER_B = "SPXW260702P05000000";

function makeQuote(
  occ_ticker: string,
  date: string,
  time: string,
  bid: number,
  ask: number,
): QuoteRow {
  return {
    occ_ticker,
    timestamp: `${date} ${time}`,
    bid,
    ask,
  };
}

function partitionPath(dataDir: string, underlying: string, date: string): string {
  return join(
    dataDir,
    "market",
    "option_quote_minutes",
    `underlying=${underlying}`,
    `date=${date}`,
    "data.parquet",
  );
}

describe("ParquetQuoteStore.writeQuotes validity and XNYS calendar guard", () => {
  let fixture: FixtureHandle;
  let store: ParquetQuoteStore;
  let warnSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(async () => {
    fixture = await buildStoreFixture({ parquetMode: true });
    store = new ParquetQuoteStore(fixture.ctx);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    fixture.cleanup();
  });

  it("keeps normal and valid zero-bid OTM quotes while dropping invalid price rows", async () => {
    const date = "2026-07-02";
    const batch: QuoteRow[] = [
      // Valid: normal, locked, and zero-bid OTM
      makeQuote(TICKER_A, date, "09:30", 1.0, 1.2),
      makeQuote(TICKER_A, date, "09:31", 1.5, 1.5),
      makeQuote(TICKER_A, date, "09:32", 0, 0.05),
      // Invalid: 0/0, negative bid, non-positive ask, crossed, NaN, Infinity
      makeQuote(TICKER_A, date, "09:33", 0, 0),
      makeQuote(TICKER_A, date, "09:34", -0.05, 0.1),
      makeQuote(TICKER_A, date, "09:35", -0.2, -0.1),
      makeQuote(TICKER_A, date, "09:36", 1.5, 1.2),
      makeQuote(TICKER_A, date, "09:37", Number.NaN, 1.0),
      makeQuote(TICKER_A, date, "09:38", 1.0, Number.NaN),
      makeQuote(TICKER_A, date, "09:39", Number.POSITIVE_INFINITY, 1.0),
      makeQuote(TICKER_A, date, "09:40", 1.0, Number.POSITIVE_INFINITY),
      makeQuote(TICKER_A, date, "09:41", Number.NEGATIVE_INFINITY, 1.0),
    ];

    await store.writeQuotes("SPX", date, batch);

    const readBack = await store.readQuotes([TICKER_A], date, date);
    const rows = readBack.get(TICKER_A) ?? [];
    expect(rows.map((r) => ({ time: r.timestamp.slice(11), bid: r.bid, ask: r.ask }))).toEqual([
      { time: "09:30", bid: 1.0, ask: 1.2 },
      { time: "09:31", bid: 1.5, ask: 1.5 },
      { time: "09:32", bid: 0, ask: 0.05 },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("dropped 9/12"));
  });

  it("writes no partition when an all-invalid batch targets a fresh date", async () => {
    const date = "2026-07-02";
    await store.writeQuotes("SPX", date, [
      makeQuote(TICKER_A, date, "09:30", 0, 0),
      makeQuote(TICKER_A, date, "09:31", 2.0, 1.0),
      makeQuote(TICKER_A, date, "09:32", Number.NaN, Number.NaN),
    ]);

    expect(existsSync(partitionPath(fixture.ctx.dataDir, "SPX", date))).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("all 3 quotes filtered"));
  });

  it("leaves an existing partition's bytes and rows untouched on an all-invalid batch", async () => {
    const date = "2026-07-02";
    const initial = [
      makeQuote(TICKER_A, date, "09:30", 1.0, 1.2),
      makeQuote(TICKER_B, date, "09:30", 0, 0.05),
    ];
    await store.writeQuotes("SPX", date, initial);

    const file = partitionPath(fixture.ctx.dataDir, "SPX", date);
    const bytesBefore = readFileSync(file);

    await store.writeQuotes("SPX", date, [
      makeQuote(TICKER_A, date, "09:30", 0, 0),
      makeQuote(TICKER_A, date, "09:31", -1, 0.5),
    ]);

    expect(readFileSync(file)).toEqual(bytesBefore);
    const readBack = await store.readQuotes([TICKER_A, TICKER_B], date, date);
    expect(readBack.get(TICKER_A)).toHaveLength(1);
    expect(readBack.get(TICKER_B)).toHaveLength(1);
  });

  it("skips weekends, XNYS weekday holidays, and malformed dates while writing open and out-of-horizon dates", async () => {
    // Closed weekends and XNYS full-day holiday (Independence Day observed)
    for (const closedDate of ["2025-01-04", "2025-01-05", "2026-07-03"]) {
      await store.writeQuotes("SPX", closedDate, [
        makeQuote(TICKER_A, closedDate, "09:30", 1, 1.2),
      ]);
      expect(existsSync(partitionPath(fixture.ctx.dataDir, "SPX", closedDate))).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`underlying=SPX date=${closedDate} rows=1`)),
      );
    }

    // Invalid / rolled-over calendar dates
    for (const badDate of ["2025-02-30", "not-a-date"]) {
      await store.writeQuotes("SPX", badDate, [makeQuote(TICKER_A, badDate, "09:30", 1, 1.2)]);
      expect(existsSync(partitionPath(fixture.ctx.dataDir, "SPX", badDate))).toBe(false);
    }

    // Valid XNYS trading day
    await store.writeQuotes("SPX", "2026-07-02", [
      makeQuote(TICKER_A, "2026-07-02", "09:30", 1.0, 1.2),
    ]);
    expect(existsSync(partitionPath(fixture.ctx.dataDir, "SPX", "2026-07-02"))).toBe(true);
    expect(
      (await store.readQuotes([TICKER_A], "2026-07-02", "2026-07-02")).get(TICKER_A),
    ).toHaveLength(1);

    // Out-of-horizon historical date (RangeError pass-through)
    await store.writeQuotes("SPX", "2021-12-31", [
      makeQuote(TICKER_A, "2021-12-31", "09:30", 1.0, 1.2),
    ]);
    expect(existsSync(partitionPath(fixture.ctx.dataDir, "SPX", "2021-12-31"))).toBe(true);
    expect(
      (await store.readQuotes([TICKER_A], "2021-12-31", "2021-12-31")).get(TICKER_A),
    ).toHaveLength(1);
  });

  it("records exact PartitionQualityCounts for partial-filter writes on fresh and merged partitions", async () => {
    const date = "2026-07-02";
    const receiptStore = new FilePartitionCommitStore(join(fixture.ctx.dataDir, "market"));

    // 1. Fresh partition: 4 incoming (2 valid + 2 invalid) -> written=2, dropped=2, input=4
    const freshAttempt = await runPartitionCommitAttempt(
      { attemptId: "quote-fresh-partial-filter", recorder: receiptStore },
      () =>
        store.writeQuotes("SPX", date, [
          makeQuote(TICKER_A, date, "09:30", 1.0, 1.2),
          makeQuote(TICKER_A, date, "09:31", 0, 0.05),
          makeQuote(TICKER_A, date, "09:32", 0, 0),
          makeQuote(TICKER_A, date, "09:33", 2.0, 1.0),
        ]),
    );

    expect(freshAttempt.receipts).toHaveLength(1);
    expect(freshAttempt.receipts[0].receipt.quality).toEqual({
      inputRows: 4,
      writtenRows: 2,
      droppedRows: 2,
    });

    // 2. Merged partition: TICKER_A (2 existing rows) is retained while TICKER_B
    // brings 3 incoming rows (2 valid + 1 invalid) -> written=4, dropped=1, input=5.
    const mergeAttempt = await runPartitionCommitAttempt(
      { attemptId: "quote-merged-partial-filter", recorder: receiptStore },
      () =>
        store.writeQuotes("SPX", date, [
          makeQuote(TICKER_B, date, "09:30", 2.0, 2.2),
          makeQuote(TICKER_B, date, "09:31", 0, 0.1),
          makeQuote(TICKER_B, date, "09:32", Number.NaN, 2.5),
        ]),
    );

    expect(mergeAttempt.receipts).toHaveLength(1);
    expect(mergeAttempt.receipts[0].receipt.quality).toEqual({
      inputRows: 5,
      writtenRows: 4,
      droppedRows: 1,
    });

    const readBack = await store.readQuotes([TICKER_A, TICKER_B], date, date);
    expect(readBack.get(TICKER_A)).toHaveLength(2);
    expect(readBack.get(TICKER_B)).toHaveLength(2);
  });
});
