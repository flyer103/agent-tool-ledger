# Security Policy

## Supported versions

The latest minor published on npm currently receives security fixes. That is the 0.2.x line. Older versions do not receive fixes.

## Reporting a vulnerability

Report vulnerabilities with [GitHub private vulnerability reporting](https://github.com/flyer103/agent-tool-ledger/security/advisories/new). Do not open a public issue for a vulnerability.

Include the affected version, a reproduction, and the impact.

This is a single-maintainer project. Reports are acknowledged within 7 days on a best-effort basis.

## Scope

Secret redaction misses, and leaks of raw secrets into the ledger or report output, are in scope.

The tool runs locally and sends no telemetry.

## Supply chain

Releases are published from GitHub Actions via npm trusted publishing with provenance. Verify a published package with `npm audit signatures`.
