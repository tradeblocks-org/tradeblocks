module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/__tests__"],
  testMatch: [
    "**/market-data-coverage.test.mjs",
    "**/oi-backfill.test.mjs",
    "**/refresh-market-data-*.test.mjs",
  ],
  transform: {},
};
