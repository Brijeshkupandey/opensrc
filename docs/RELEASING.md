# Publishing AskSafe as open source

A checklist for the first public release. Each step says who does it: **you** (it needs your accounts or your
decision) or **either** (Claude can do it once you approve).

## 1. Verify (before anything is public)

- [ ] **you** — On your Mac, in `~/Projects/AskSafe`:
      `corepack enable && pnpm install && pnpm build && pnpm check` → everything passes.
- [ ] **you** — `bash setup/install-github-files.sh` (copies CI and templates into `.github`).
- [ ] **you** — Try the demo from the repository folder: `pnpm asksafe demo ../asksafe-demo`, then
      `pnpm asksafe serve --ui --project ../asksafe-demo/asksafe.yaml` and open http://127.0.0.1:8787.
- [ ] **you** — One live AI check: put a key in `../asksafe-demo/.env` (or set `provider: copilot` in its
      `asksafe.yaml` after `copilot login`) and run
      `pnpm asksafe ask "What were our sales last month?" --sql --project ../asksafe-demo/asksafe.yaml` and
      `pnpm asksafe eval --only sales-last-month --project ../asksafe-demo/asksafe.yaml`.
- [ ] **either** — Final scan: no company names, secrets or personal data
      (`git grep -niE "password|secret|token"` shows only documentation and test values).

## 2. Create the GitHub repository

The repository is prepared on the Mac (git history with one signed-off commit, links pointing to
`github.com/Brijeshkupandey/opensrc`). One script does the rest — creates the public repository, pushes, and
turns on the settings in step 3:

```bash
brew install gh                     # once, if the GitHub CLI is not installed
cd ~/Projects/AskSafe
bash setup/publish-to-github.sh     # opens the browser once to sign in to GitHub
```

## 3. GitHub protections (done by the script; check in Settings)

- [ ] Code security: **private vulnerability reporting**, **Dependabot alerts and security updates**,
      **secret scanning with push protection**, **CodeQL default setup**.
- [ ] Branches: protect `main` — require a pull request, require the **CI** check, block force pushes.
- [ ] General: description "Ask your database questions in plain English — safely", topics `text-to-sql`,
      `nl2sql`, `mcp`, `llm`, `sql`, `row-level-security`; enable **Discussions**.
- [ ] Wait for the first CI run to pass on GitHub.

## 4. Publish to npm

- [ ] **you** — Create an npm account with two-factor authentication, and the organisation **asksafe**
      (free for public packages) so the `@asksafe/*` names are yours.
- [ ] **you** — `npm login`, then from the repository root:

```bash
pnpm build && pnpm check
pnpm -r --filter "./packages/*" publish --access public --no-git-checks
```

  (`@asksafe/web` is private and is skipped; its build ships inside the `asksafe` package.)
- [ ] **either** — Check: `npm install -g asksafe && asksafe demo /tmp/try && cd /tmp/try && asksafe validate`.
- [ ] Later: publish from GitHub Actions with npm provenance instead of your laptop.

## 5. Announce

- [ ] GitHub release `v0.1.0` with the CHANGELOG text and the screenshots.
- [ ] Add to MCP server lists (the official MCP registry, awesome-mcp-servers).
- [ ] Short posts: LinkedIn, Reddit (r/LocalLLaMA, r/dataengineering), Hacker News "Show HN".

## 6. Running it as an open-source project

How open-source contribution works:

1. Someone finds AskSafe, uses it, and opens an **issue** (bug or idea) or a **discussion** (question).
2. To change code they **fork** the repository, make a branch, and open a **pull request (PR)**.
3. CI runs the tests on the PR automatically. You (the maintainer) **review**: ask for changes or approve.
4. You **merge** good PRs into `main`. Each commit carries a DCO `Signed-off-by` line confirming the author may
   contribute it under Apache 2.0 — no extra legal paperwork.
5. When enough has changed you **release** a new version (update CHANGELOG, tag, publish to npm).

Your routine as maintainer (about an hour a week to start):

- Label easy issues `good first issue` — that is how new contributors find a place to start.
- Answer issues and discussions; close what will not be done, politely, with the reason.
- Never merge a change that weakens the SQL guard, row security, privacy filter or audit log without a test
  and a clear reason (CONTRIBUTING.md says so).
- Handle security reports privately (SECURITY.md) and release fixes quickly.
- Good first tasks to list: MySQL, SQL Server and DuckDB adapters; more demo packs; translations of the UI.
