import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listExcludedXnysPartitionValues,
  listXnysSessionPartitionValues,
} from "../../../../src/test-exports.ts";
import { listMissingXnysSessions } from "../../../../src/market/stores/coverage.ts";

describe("XNYS disk partition enumeration", () => {
  let root: string;

  beforeEach(() => {
    root = join(tmpdir(), `coverage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    for (const date of ["2021-12-31", "2025-01-06", "2026-07-03", "2031-01-02", "not-a-date"]) {
      const dir = join(root, `date=${date}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "data.parquet"), "fixture");
    }
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("preserves real out-of-horizon dates while skipping malformed and known closures", () => {
    expect(listXnysSessionPartitionValues(root, "1970-01-01", "9999-12-31")).toEqual([
      "2021-12-31",
      "2025-01-06",
      "2031-01-02",
    ]);
    expect(listExcludedXnysPartitionValues(root, "1970-01-01", "9999-12-31")).toEqual([
      "2026-07-03",
      "not-a-date",
    ]);
  });
});

describe("listMissingXnysSessions", () => {
  it("reports absent sessions but not weekends or exchange holidays", () => {
    // 2026-07-03 is the observed Independence Day closure; 07-04 and 07-05 are a weekend.
    expect(
      listMissingXnysSessions(["2026-07-01"], "2026-07-01", "2026-07-07", "2026-12-01"),
    ).toEqual(["2026-07-02", "2026-07-06", "2026-07-07"]);
  });

  it("does not report today or a future session", () => {
    expect(listMissingXnysSessions([], "2026-07-06", "2026-07-10", "2026-07-08")).toEqual([
      "2026-07-06",
      "2026-07-07",
    ]);
  });

  it("clips open-ended ranges to the calendar instead of throwing", () => {
    const missing = listMissingXnysSessions([], "0000-01-01", "9999-12-31", "2022-01-05");
    expect(missing).toEqual(["2022-01-03", "2022-01-04"]);
    expect(listMissingXnysSessions([], "2010-01-04", "2010-01-08", "2026-01-01")).toEqual([]);
  });
});
