# Security Policy

AskSafe exists to give AI assistants *safe*, read-only access to data, so security reports are our highest priority.

## Reporting a vulnerability

**Do not open a public issue.** Use GitHub's private vulnerability reporting
(**Security → Report a vulnerability**) on the repository. Please include:

- what you found and its impact (for example: a query that bypasses the SQL guard, rows leaking past row
  security, data reaching the AI model despite the privacy mode, or an audit entry that can be altered unnoticed);
- steps to reproduce, with the pack, database adapter and AI provider used;
- the AskSafe version or commit.

We aim to acknowledge reports within 3 working days and to agree a fix and disclosure date with you.

## Supported versions

Until 1.0, only the latest release receives security fixes.

## Scope

In scope: the core engine, official adapters and providers, the CLI, MCP and REST servers, the UI components
and the desktop template. Out of scope: vulnerabilities in your own database, AI provider or hosting set-up.
