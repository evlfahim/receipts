# Receipts

Local-first handoff note generator: every line — what changed, what's blocked,
what to pick up — carries a proof link (`git:sha`, `file:line`, `cmd:exit`,
`log:path#L12`) that is re-verified against git, files, and test runs, and the
whole note ends in a one-click post.

Fully offline: no accounts, no API keys, no network unless you allowlist a
destination.

## Repository layout

```
packages/core   Domain layer: pure functions over injected ports (Exec, Fs,
                Git, Clipboard, Http). No Node-only or DOM imports here.
packages/cli    Thin CLI adapter (draft | verify | render | send | watch).
plugin/         Obsidian wrapper: manifest.json + main.ts + view. No domain
                logic — constructs ports and calls core.
```

## Requirements

- Node.js >= 20 (ESM)
- Zero runtime dependencies; dev tooling is TypeScript + Vitest

## Setup

```sh
npm install
```

## Scripts

```sh
npm test          # run the full Vitest suite
npm run build     # compile packages/core and packages/cli
npm run typecheck # type-check the workspace
```

## Status

Step 1 of 15: monorepo scaffolded, Vitest wired, core barrel smoke test
passing. The evidence collector, proof verifier, renderer, send adapters,
MCP server, and Obsidian wrapper are built in subsequent steps.