#!/usr/bin/env bash
# Publish AskSafe to GitHub in one go (run on your Mac from the repository root):
#   bash setup/publish-to-github.sh
# Needs the GitHub CLI (brew install gh). It will open your browser once to sign in.
set -euo pipefail
cd "$(dirname "$0")/.."
OWNER="${OWNER:-Brijeshkupandey}"
REPO="${REPO:-opensrc}"

command -v gh >/dev/null || { echo "Install the GitHub CLI first:  brew install gh"; exit 1; }
gh auth status >/dev/null 2>&1 || gh auth login --hostname github.com --git-protocol https --web

# 1. CI workflow and templates into .github, committed.
bash setup/install-github-files.sh
git add .github
git diff --cached --quiet || git commit -s -q -m "Add GitHub CI workflow, Dependabot and templates"

# 2. Create the public repository and push.
if gh repo view "$OWNER/$REPO" >/dev/null 2>&1; then
  git remote get-url origin >/dev/null 2>&1 || git remote add origin "https://github.com/$OWNER/$REPO.git"
  git push -u origin main
else
  gh repo create "$OWNER/$REPO" --public --source . --remote origin --push \
    --description "Ask your database questions in plain English — safely. Read-only SQL guard, row security, privacy modes, audit log. CLI, MCP, REST, React."
fi

# 3. Repository settings: topics, discussions, security features.
gh repo edit "$OWNER/$REPO" --enable-discussions --homepage "https://github.com/$OWNER/$REPO#readme" \
  --add-topic text-to-sql --add-topic nl2sql --add-topic mcp --add-topic llm --add-topic sql \
  --add-topic row-level-security --add-topic typescript --add-topic ai-agent
gh api -X PUT "repos/$OWNER/$REPO/private-vulnerability-reporting" >/dev/null && echo "✔ Private vulnerability reporting on"
gh api -X PUT "repos/$OWNER/$REPO/vulnerability-alerts" >/dev/null && echo "✔ Dependabot alerts on"
gh api -X PUT "repos/$OWNER/$REPO/automated-security-fixes" >/dev/null && echo "✔ Dependabot security updates on"
gh api -X PATCH "repos/$OWNER/$REPO" --input - >/dev/null <<'JSON' && echo "✔ Secret scanning and push protection on"
{"security_and_analysis":{"secret_scanning":{"status":"enabled"},"secret_scanning_push_protection":{"status":"enabled"}}}
JSON
gh api -X PATCH "repos/$OWNER/$REPO/code-scanning/default-setup" -f state=configured >/dev/null 2>&1 \
  && echo "✔ CodeQL default setup on" || echo "! CodeQL: turn on in Settings → Code security (needs the first push to finish)"

# 4. Protect main: pull requests and the CI check required, no force pushes.
gh api -X PUT "repos/$OWNER/$REPO/branches/main/protection" --input - >/dev/null <<'JSON' && echo "✔ Branch protection on main"
{"required_status_checks":{"strict":true,"contexts":["check"]},"enforce_admins":false,
 "required_pull_request_reviews":{"required_approving_review_count":0},
 "restrictions":null,"allow_force_pushes":false,"allow_deletions":false}
JSON

echo
echo "Done: https://github.com/$OWNER/$REPO"
echo "Watch the first CI run:  gh run watch --repo $OWNER/$REPO"
