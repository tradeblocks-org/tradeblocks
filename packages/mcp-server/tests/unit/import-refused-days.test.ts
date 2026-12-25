/**
 * A day the store refuses must not stop an import run, and the run must still
 * end as failed. Made-up data and a stub store only.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { StoredDataKeptError } from "../../src/db/parquet-writer.ts";
import type { MarketStores } from "../../src/market/stores/index.ts";
import { NoMarketDataError } from "../../src/market/stores/spot-store.ts";
import type { BarRow } from "../../src/market/stores/types.ts";
import { importFlatFileDay, importIndexBars } from "../../src/utils/flatfile-importer.ts";
import { importMarketCsvFile } from "../../src/utils/market-importer.ts";

const DAYS = ["1999-01-04", "1999-01-05"];
// The importer reads a day's file from this fixed folder before it downloads.
const FLAT_DIR = "/tmp/massive-flat-index";

function refusingStore(refusedDay: string) {
  const writeBars = jest.fn(async (ticker: string, date: string, bars: BarRow[]) => {
    if (date !== refusedDay) return;
    throw new StoredDataKeptError(
      `spot ticker=${ticker} date=${date}`,
      [
        {
          name: ticker,
          storedMinutes: 78,
          incomingMinutes: bars.length,
          missingMinutes: 77,
          storedSource: "5-minute bars",
          incomingSource: "1-minute bars",
        },
      ],
      0,
      bars.length,
    );
  });
  const getCoverage = async () => ({
    earliest: null,
    latest: null,
    missingDates: [],
    totalDates: 0,
  });
  return { writeBars, stores: { spot: { writeBars, getCoverage } } as unknown as MarketStores };
}

let dir: string;
let quiet: Array<{ mockRestore: () => void }>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "import-refused-"));
  quiet = [
    jest.spyOn(console, "warn").mockImplementation(() => undefined),
    jest.spyOn(console, "log").mockImplementation(() => undefined),
  ];
});

afterEach(() => {
  for (const spy of quiet) spy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
  for (const day of DAYS) rmSync(join(FLAT_DIR, `${day}.csv.gz`), { force: true });
});

function writeFlatFile(day: string): void {
  mkdirSync(FLAT_DIR, { recursive: true });
  const nanos = `${Date.parse(`${day}T15:00:00Z`)}000000`; // 10:00 ET
  writeFileSync(
    join(FLAT_DIR, `${day}.csv.gz`),
    gzipSync(`ticker,open,close,high,low,window_start\nI:SPX,100,101,102,99,${nanos}\n`),
  );
}

describe("imports with a refused day", () => {
  it("importMarketCsvFile writes the later days, then fails with the list", async () => {
    const file = join(dir, "bars.csv");
    writeFileSync(
      file,
      "date,time,open,high,low,close\n" +
        DAYS.map((day) => `${day},09:30,100,102,99,101\n`).join(""),
    );
    const { stores, writeBars } = refusingStore(DAYS[0]);
    await expect(
      importMarketCsvFile(stores, {
        filePath: file,
        ticker: "SPX",
        columnMapping: {
          date: "date",
          time: "time",
          open: "open",
          high: "high",
          low: "low",
          close: "close",
        },
      }),
    ).rejects.toThrow(/1 of 2 dates refused, 1 rows saved.*date=1999-01-04/);
    expect(writeBars.mock.calls.map(([, date]) => date)).toEqual(DAYS);
  });

  it("importIndexBars writes the later days, then fails with the list", async () => {
    DAYS.forEach(writeFlatFile);
    const { stores, writeBars } = refusingStore(DAYS[0]);
    await expect(importIndexBars(DAYS[0], DAYS[1], ["SPX"], stores)).rejects.toThrow(
      /1 of 2 dates had refused data, 1 bars saved.*1999-01-04/,
    );
    expect(writeBars.mock.calls.map(([, date]) => date)).toEqual(DAYS);
  });

  it("importIndexBars runs as the first import into an empty folder", async () => {
    writeFlatFile(DAYS[1]);
    const { stores, writeBars } = refusingStore("never");
    stores.spot.getCoverage = async () => {
      throw new NoMarketDataError("No market data at all");
    };
    await expect(importIndexBars(DAYS[1], DAYS[1], ["SPX"], stores)).resolves.toMatchObject({
      totalImported: 1,
    });
    expect(writeBars).toHaveBeenCalledTimes(1);
  });

  it("importFlatFileDay reports the refusal as the day's error", async () => {
    writeFlatFile(DAYS[0]);
    const { stores } = refusingStore(DAYS[0]);
    expect(await importFlatFileDay(DAYS[0], "SPX", stores, "index")).toMatchObject({
      imported: 0,
      skipped: false,
      error: expect.stringMatching(/^stored_data_kept: .*date=1999-01-04/),
    });
  });
});
