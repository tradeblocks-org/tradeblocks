module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/__tests__"],
  testMatch: [
    "**/enrichment-check.test.mjs",
    "**/market-data-coverage.test.mjs",
    "**/oi-backfill.test.mjs",
    "**/refresh-market-data-*.test.mjs",
  ],
  transform: {},
};
