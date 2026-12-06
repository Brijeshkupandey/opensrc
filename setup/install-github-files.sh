#!/usr/bin/env bash
# Copies the GitHub configuration (CI workflow, Dependabot, issue and pull-request templates)
# from setup/github into .github. Run once from the repository root:  bash setup/install-github-files.sh
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .github
cp -R setup/github/. .github/
echo "✔ Installed .github (workflows/ci.yml, dependabot.yml, ISSUE_TEMPLATE, PULL_REQUEST_TEMPLATE.md)"
