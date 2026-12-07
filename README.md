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

## Domain types (packages/core/src/types.ts)

- `ProofRef` — one of `git:<sha>`, `file:<path>:<line>`, `cmd:<exit>:<command>`,
  `log:<path>#L<line>`; parse with `parseProofRef`, render with `formatProofRef`.
- `Claim` — a line of the note with one or more proof refs; blocked claims must
  also carry `owner` and `unblock` (`validateBlockedClaim`).
- `Section` — one of the fixed ids `changed | blocked | pickup | proof-index`.
- `Note` — versioned document with `generatedAt`, `branch`, and sections in
  canonical order.
- All validators are hand-rolled (no zod) and return
  `ValidationResult<T>` (`{ ok, value } | { ok, errors }`) instead of throwing.

## Status

Step 2 of 15: Claim / Proof / Section / Note types with hand-rolled validators
and unit tests (accept, reject, malformed-ref cases) are in place. The evidence
collector, proof verifier, renderer, send adapters, MCP server, and Obsidian
wrapper are built in subsequent steps.