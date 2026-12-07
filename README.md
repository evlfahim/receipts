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

## Ports and the git adapter (packages/core/src/ports.ts, git.ts)

- `ExecPort` — run one command, get `{ exit, stdout, stderr }`; non-zero exits
  are data, never thrown.
- `FsPort` — readFile / writeFile / exists / isDirectory / listDir / mkdirp /
  rmFile; the file surface the core needs.
- `GitPort` — currentBranch, headSha, status (`--porcelain`), log,
  diffNameOnly, and `collect()` returning a typed `GitEvidence` object.
- `createGitAdapter(exec)` builds a GitPort over any ExecPort; non-zero git
  exits throw `GitError` with stderr attached. Log parsing uses `\x1f`/`\x1e`
  separators so subjects with any characters round-trip safely.

## Proof resolver and verifier (packages/core/src/proof.ts)

- `resolveProofRef(ref, ports, options)` re-resolves one ref against the
  injected Git/Fs/Exec ports and classifies it `verified | stale | broken`:
  - `git:<sha>` — verified when reachable from HEAD; stale when the object
    exists but is unreachable (rewritten history, probed via
    `git cat-file -e`); broken when it does not exist.
  - `file:<path>:<line>` / `log:<path>#L<line>` — verified when the file
    exists and has at least `line` lines; broken otherwise.
  - `cmd:<exit>:<command>` — re-run through the Exec port; verified when the
    exit matches, broken when it differs, stale when `skipCommands` is set.
- `verifyProofs(refs, ports, options)` aggregates a `VerificationReport`
  (`ok`, `resolutions`, `verified`/`stale`/`broken` lists); any broken ref
  makes `ok` false so unproven claims can never ship silently. Stale refs
  are reported but do not fail.
- `verifyNoteProofs(note, ...)` collects every proof across all sections;
  `formatVerificationReport` renders CLI-ready lines.

## Status

Step 4 of 15: proof resolver and verifier implemented for all four ref kinds
with verified/stale/broken classification, tested against fake ports and a
real fixture repo in the OS temp folder (83 tests passing). The evidence
collector, renderer, send adapters, MCP server, and Obsidian wrapper are
built in subsequent steps.