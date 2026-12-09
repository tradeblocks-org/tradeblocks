# Contributing to TradeBlocks

This guide is written so both **AI coding agents** (Claude, Codex, Gemini, etc.) and human
contributors can file actionable bug reports, propose features, and open clean pull requests.

**Core rule:** File bugs and feature requests on GitHub first so reproduction details are never lost
in chat, then post the GitHub issue link in the TradeBlocks Discord.

## Privacy and Redaction — What Never to Include

Before creating an issue, pull request, or Discord message, strip every piece of personal or secret
data. **Never include:**

- Brokerage or Option Omega account numbers, account IDs, emails, usernames, or personal names
- API keys, tokens, passwords, `.env` files, or credentials files (Massive, ThetaData, OAuth/JWT
  secrets, etc.)
- Full broker exports, personal P&L statements, or raw `tradelog.csv`, `dailylog.csv`, or
  `reportinglog.csv` files containing personal account history or balances
- Private hostnames, internal URLs, or local absolute paths containing your username (replace with
  `~/...` or `<data-dir>`)

Instead of uploading real exports, describe the **data shape** (file types, headers, row count, date
range, `plBasis`, storage/provider settings) and include a **small synthetic CSV** (2–10 fabricated
rows) that reproduces the issue.

## How to File a Bug Report

Use the [Bug Report form](https://github.com/tradeblocks-org/tradeblocks/issues/new?template=bug.yml)
(`.github/ISSUE_TEMPLATE/bug.yml`). Include all of the following:

1. **TradeBlocks version and environment:** `tradeblocks-mcp` version (from the MCP `initialize`
   handshake, `packages/mcp-server/package.json`, or your installed/pinned npm version), web app
   (`tradeblocks.io` or local git commit SHA), Node version, OS, and MCP client + transport
   (`stdio` vs. `--http`) if applicable.
2. **MCP tool or web page:** The exact MCP tool name (for example, `import_csv`, `get_statistics`,
   `filter_curve`, `analyze_edge_decay`) or web route (for example, `/performance-blocks`).
3. **Data shape (redacted):** Which CSVs are present (`tradelog.csv`, `dailylog.csv`,
   `reportinglog.csv`, user dataset), relevant column headers, row count, date range, `plBasis`
   (`net_includes_fees` vs. `gross_before_fees`), and whether `TRADEBLOCKS_PARQUET=true` or a market
   data provider is enabled.
4. **Minimal reproduction:** Exact MCP tool call arguments (JSON) or web UI steps, plus a minimal
   synthetic CSV snippet if the bug depends on input rows.
5. **Expected vs. actual numbers or behavior:** Concrete expected values (with formula or manual
   check) alongside the actual tool/UI output or exact error text.

### Filing via GitHub CLI (`gh`)

Agents with `gh` authenticated can open a structured bug report directly without dropping fields:

```bash
gh issue create \
  --repo tradeblocks-org/tradeblocks \
  --label bug \
  --title "[Bug]: <tool or page>: <short symptom>" \
  --body-file bug-report.md
```

Structure `bug-report.md` with the same headings as `.github/ISSUE_TEMPLATE/bug.yml`:
`### TradeBlocks version`, `### MCP tool or web page`, `### Data shape (no personal account data)`,
`### Minimal reproduction`, and `### Expected vs. actual numbers / behavior`.

### After opening the issue

Post the GitHub issue URL in the TradeBlocks Discord with a one- or two-sentence summary.

## How to Propose a Feature

Use the
[Feature Request form](https://github.com/tradeblocks-org/tradeblocks/issues/new?template=feature.yml)
(`.github/ISSUE_TEMPLATE/feature.yml`). Describe:

- The problem or analysis workflow gap
- Which MCP tool, `@tradeblocks/lib` export, or web page is affected (or whether it is a new one)
- The proposed parameters, output shape, formula, or UI behavior
- A small anonymized example showing input and expected output
- Backwards-compatibility notes (existing callers and key-free CSV import must keep working when new
  options are omitted)

Then post the GitHub issue link in the TradeBlocks Discord.

## How to Open a Pull Request

1. **Fork and branch:** Fork `tradeblocks-org/tradeblocks` (or branch directly if you have write
   access) and create a focused branch from `master`:

   ```bash
   git checkout -b fix/<short-slug>   # or feat/<short-slug>
   ```

2. **Install dependencies:** Use Node 24 (`.node-version`) and run:

   ```bash
   npm install
   ```

3. **Read the repository guide first:** Read [`AGENTS.md`](AGENTS.md) and
   [`docs/development.md`](docs/development.md) before changing code. Key invariants:
   - Preserve backwards compatibility for existing tools and public interfaces.
   - Keep market-data providers opt-in; CSV import must work without an API key.
   - Treat trade dates as US Eastern calendar dates (`YYYY-MM-DD`), not UTC instants.
   - Keep gross P&L and commissions separate; apply prior-day values to close-derived market fields.
   - Add unit tests for every bug fix or new pure-logic utility (`tests/unit/` for `@tradeblocks/lib`
     and web code; `packages/mcp-server/tests/unit/` for MCP server utilities).
   - If you update `AGENTS.md`, edit `docs/ai-assistant-entry.md` and run
     `node scripts/generate-agent-entry-files.mjs` so both files stay in sync.

4. **Run checks locally before pushing:**

   ```bash
   npm run verify    # typecheck, lint, format:check (use `npm run format` to fix formatting)
   npm test          # root library, frontend, and market-tools test suites
   ```

   If your change touches `packages/mcp-server`, also run:

   ```bash
   npm run build -w packages/mcp-server
   npm test -w packages/mcp-server
   TZ=Pacific/Kiritimati npm test -w packages/mcp-server
   ```

   Running the MCP suite under `TZ=Pacific/Kiritimati` (UTC+14) matches CI and catches calendar-date
   versus UTC-timestamp bugs.

5. **Open the pull request:** Target `master`, fill out `.github/pull_request_template.md`, link the
   issue (`Fixes #<number>`), and report the exact commands and pass/fail counts you ran.

## Questions and Discord

Use the TradeBlocks Discord for usage questions, setup troubleshooting, strategy workflow
discussions, and sharing links to GitHub issues or PRs you have opened. Keep bug reproductions and
feature specifications in GitHub issues rather than pasting long logs or transcripts into chat.

### Forwardable Discord Blurb

Copy and paste this message in Discord to get someone's agent started:

```text
Point your agent at https://github.com/tradeblocks-org/tradeblocks/blob/master/CONTRIBUTING.md and ask it to file this as a GitHub issue using the bug or feature form (or open a PR with a fix and tests), making sure to strip any account numbers, credentials, or personal broker exports first — then drop the GitHub link back here in Discord so we can pick it up cleanly.
```
