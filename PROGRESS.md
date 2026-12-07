# Progress

| Phase | Status | Updated |
| --- | --- | --- |
| 0 — Decide and set up | ✅ Done (GitHub publishing deferred by choice) | 2026-12-06 |
| 1 — Core engine | ✅ Done | 2026-12-06 |
| 2 — Any AI provider | 🔄 Built and tested against mock servers; live model run still to do | 2026-12-06 |
| 3 — Any database | ✅ Done (SQLite, PostgreSQL tested; Oracle tests run in GitHub CI) | 2026-12-06 |
| 4 — Packs and `init` | ✅ Done | 2026-12-06 |
| 5 — Interfaces | ✅ Done (REST, browser UI, React) | 2026-12-06 |
| 6 — Desktop template | ✅ Done (Linux AppImage built and tested; macOS/Windows built by GitHub workflow) | 2026-12-06 |
| 7 — Docs and community | 🔄 Docs done; more adapters and the public release still to do | 2026-12-06 |

Status marks: ⬜ not started · 🔄 in progress · ✅ done · ❌ blocked

---

## Phase 0 — Decide and set up (2026-12-06)
- Name AskSafe (`asksafe` and `@asksafe/*` free on npm, checked 2026-12-06), Apache 2.0, community files, CI.
- Open: run `bash setup/install-github-files.sh` to copy `setup/github` into `.github` on the Mac (that folder
  cannot be written remotely); the GitHub repository is created by `setup/publish-to-github.sh`.

## Phase 1 — Core engine (2026-12-06)
- Engine ported into `@asksafe/core` with no business vocabulary; contracts folded in; CLI and MCP moved out.
- Generic configuration (`database.kind`, `ai.provider`), registries for adapters and providers, YAML pack
  manifests (`loadPack`), project files (`asksafe.yaml`, `${ENV}` interpolation, plug-in loading).
- Checks: 147 core tests pass (guard, row security, privacy, policy, audit, history, exports, scorer, plug-ins,
  drafts, schemas). No company-specific words in the code.

## Phase 2 — Any AI provider (2026-12-06)
- Built in: OpenAI-compatible (OpenAI, Azure v1, Ollama, LM Studio, vLLM) and Anthropic Messages API.
  Plug-in: `@asksafe/provider-copilot`. Providers are created on first use.
- Policy `allowedProviders` / `allowedBaseUrls` checked against the provider's default endpoint too.
- Checks: tool-calling loops tested against mock OpenAI and Anthropic servers; CLI `ask`, REST, browser and
  desktop tests answer through a mock OpenAI-compatible model.
- Open: run `asksafe eval` on the demo with a real cloud model and a local model.

## Phase 3 — Any database (2026-12-06)
- `@asksafe/db-postgres`: read-only transactions, statement timeout, cursor reads, cancellation, catalogue,
  search_path pinned to the schema, upper-case naming; SQLite→PostgreSQL importer. `@asksafe/db-oracle` ported.
- Guard extended for PostgreSQL escape routes (pg_*, dblink, *_to_xml, COPY, set_config, large objects, …).
- Checks: 63 PostgreSQL tests on PostgreSQL 16, including all 55 golden reference queries giving the same
  results as SQLite, read-only enforcement, timeouts, cancel and row security with masking.

## Phase 4 — Packs and init (2026-12-06)
- `asksafe init` drafts a project from SQLite, PostgreSQL or Oracle: vocabulary (labels, formats, sensitive and
  categorical columns, relationships), pack.yaml, golden.yaml, policy.json, .env.example, .gitignore.
- `asksafe demo` with a bundled sales pack and data generator; JSON Schemas for all files.
- Checks: CLI end-to-end tests (demo, init on SQLite and PostgreSQL, validate, eval, row security, identity rules).

## Phase 5 — Interfaces (2026-12-06)
- `@asksafe/server` (REST: OS user on loopback / JWT / SSO proxy; rate limits; exports; static UI with CSP),
  `@asksafe/react` (UI components + REST client), `@asksafe/web` (browser app, `asksafe serve --ui`).
- Checks: 12 server tests, 6 React tests, Chromium test of the browser app, MCP tests.

## Phase 6 — Desktop template (2026-12-06)
- `examples/desktop`: Electron window over the in-app REST server with a per-launch token.
- Checks: Electron end-to-end test (asks in the window; API refuses callers without the token).

## Phase 7 — Docs and community (2026-12-06)
- README, docs (getting started, configuration, packs, databases, AI providers, interfaces, security,
  architecture), package READMEs, contributing guide, changelog, CI with PostgreSQL, browser and desktop tests.
- Packing verified: every package packs, installs into a clean project and the CLI runs on plain Node.js.

## Verification and release preparation (2026-12-06)
- Mac copy is identical to the tested source (checksums match); leftover files removed.
- Independent run on the user's machine (Linux VM): install, build, type check, lint and formatting pass;
  core 148, server 12, MCP 4, React 6 and CLI 9 tests pass (PostgreSQL, browser and desktop tests need
  services that VM lacks; they pass in the cloud run: 245 tests in total).
- `pnpm asksafe …` now works from the repository folder (runs in the caller's folder).
- docs/RELEASING.md: the publishing checklist and how running an open-source project works.
- Waiting for: the owner's verification on the Mac, one live AI model check, and the go-ahead to publish.

## Completion pass (2026-12-06)
- Desktop: app bundled with esbuild; Linux AppImage built with electron-builder; the packaged app passes the
  end-to-end test. New `Desktop installers` workflow builds .dmg / .exe / .AppImage on GitHub.
- Oracle: 6 live adapter tests added; new `oracle` CI job runs them against Oracle Database Free.
- Test report: docs/TEST-REPORT.md (246 passed, 6 Oracle tests run in CI).
- Live AI model verified with Anthropic Claude: 59/61 golden questions and every safety scenario pass (docs/TEST-REPORT.md). Defaults moved to `claude-sonnet-5-5`.
- New databases: `@asksafe/db-mysql` (MySQL 8 / MariaDB; 63 live tests pass on MySQL 8.0, incl. all golden
  queries) and `@asksafe/db-sqlserver` (SQL Server / Azure SQL; live tests run in CI). Guard hardened for MySQL
  comments, backslash strings and SQL Server brackets; exact table spelling enforced where names are
  case-sensitive. Real AI on MySQL: 57/61 golden questions, and an unseen HR database worked from `asksafe init`.
- Redis: `@asksafe/db-redis` maps keys to tables (`redis-tables.yaml`, drafted by `asksafe init --db redis`)
  and answers from a read-only SQLite snapshot. 68 live tests (incl. all golden queries), real-AI test on an
  unseen Redis database.
- Still needs the owner: running the publish launcher
  (GitHub sign-in) — `Projects/Publish AskSafe to GitHub.command`.
