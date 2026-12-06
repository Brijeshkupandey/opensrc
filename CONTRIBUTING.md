# Contributing to AskSafe

Thank you for helping! This guide explains how to propose changes.

## Ground rules

1. **Safety first.** Never weaken the SQL guard, row security, privacy filter or audit log to make a test pass.
   A change that relaxes a safety rule needs its own issue and an explicit maintainer decision.
2. **No real data or secrets.** Use only public sample data. Never commit `.env` files, keys, passwords or exports.
3. **Business terms belong in packs.** Teach AskSafe a new term by editing a pack's vocabulary and adding a
   golden question — not by tweaking the system prompt.
4. **Every number must come from a query result.** Answers never invent figures.

## Workflow

1. Open an issue first for anything larger than a small fix, so we can agree on the approach.
2. Fork the repository and create a branch from `main`.
3. Make your change with tests. Run `pnpm check` and make sure it passes.
4. Open a pull request using the template and link the issue.

## Development set-up

Requirements: Node.js 22.13+, pnpm 10 (`corepack enable`).

```bash
pnpm install          # also downloads Electron for the desktop example
pnpm build            # builds every package and the browser UI (packages/cli/web)
pnpm check            # type check, lint, formatting and all tests
pnpm asksafe demo ../demo   # run the CLI from source
```

Some tests need extra services and skip themselves without them:

| Tests                              | Needs                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------- |
| PostgreSQL adapter, `init --db postgres` | `PG_TEST_URL=postgres://postgres@127.0.0.1:5432/asksafe_test` (an empty test database; an admin account, as the tests create a schema and a read-only role) |
| Browser UI                         | the UI built (`pnpm build`) and Playwright's Chromium (`npx playwright install chromium`) |
| Desktop                            | a display (Linux: `xvfb-run -a pnpm test`)                                  |

The demo pack's data generator lives in `packages/core/test/fixtures/sales/seed.ts`; after changing it run
`pnpm --filter asksafe build:demo`. After changing a validator run `pnpm --filter @asksafe/core gen:schemas`.

## Developer Certificate of Origin (DCO)

We use the [Developer Certificate of Origin](https://developercertificate.org/) instead of a contributor
licence agreement. Sign off every commit to confirm you wrote the change or have the right to submit it
under the Apache 2.0 licence:

```bash
git commit -s -m "Add Postgres adapter timeout option"
```

This adds a `Signed-off-by: Your Name <you@example.com>` line to the commit message.

## Coding conventions

- TypeScript in strict mode, ES modules, Node.js 22.13+.
- Validate all external input (config files, packs, HTTP requests, AI output) with a schema.
- Keep the core free of any business vocabulary; domain knowledge lives in packs.
- Write tests with Vitest next to the package they cover.
