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

## Evidence collector (packages/core/src/collect.ts)

- `collectEvidence(ports, options)` reads the `.handoff/last.json` marker
  (`readMarker` / `parseMarker` / `formatMarker`), collects git evidence
  since the marker via the Git port, runs the configured test commands
  through the Exec port, and assembles a draft `Note`:
  - **What changed** — one claim per commit (proof `git:<shortSha>`) plus
    one claim per changed file (proof `file:<path>:1`).
  - **What's blocked** — empty until blocker rules land (step 7).
  - **What to pick up** — one claim per failing test command (proof
    `cmd:<exit>:<command>`).
  - **Proof index** — one claim per unique proof ref in the note.
- First run (no marker) reports the whole reachable history; an incremental
  run reports only commits since the marker's `headSha`.
- The result includes the `HandoffMarker` the next run should write, so the
  store stays idempotent (see the local store section below).
- Deterministic: the same repo state, marker, timestamp, and command results
  produce byte-identical notes (asserted by tests).

## Deterministic renderer (packages/core/src/render.ts)

- `renderNote(note, options?)` renders a Note as markdown: the three fixed
  sections (What changed / What's blocked / What to pick up) plus a Proof
  index appendix. The same note always produces byte-identical output
  (snapshot-tested).
- Every rendered claim line ends with its proof link(s) —
  `[git:<sha>](#proof-git-<sha>)` — and every link resolves to an anchored
  entry in the Proof index (`proofAnchor` / `proofLink`); tests assert both
  invariants over the full rendered document.
- Blocked-claim metadata renders inline (`owner: … — unblock: …`), and
  `unproven` claims are flagged `**UNPROVEN**` (enforced by the blocker rules
  below).
- `options.statuses` (keyed by canonical ref string) marks stale/broken refs
  on their links (`⚠stale` / `✗broken`) so a verified note can be rendered
  with its verification results.

## Blocker rules (packages/core/src/blocked.ts)

- A blocked line must name an **owner**, an **unblock condition**, and carry
  at least one **proof**. `checkBlockedClaim` reports one violation per
  missing requirement; blank strings count as missing.
- `applyBlockerRules(note)` checks the blocked section and returns a new note
  with violating claims flagged `status: "unproven"` (rendered as
  `**UNPROVEN**`); the input note is never mutated.
- `verifyNote(note, ports, options)` runs both gates — blocker rules and
  proof resolution — and fails (`ok: false`) when either fails, so an
  unproven blocker can never ship silently even when every ref resolves.
- The collector accepts `blocked` entries (`BlockedEntry[]`); incomplete
  entries are flagged UNPROVEN at draft time and fail verification.

## Local store (packages/core/src/store.ts)

- **Append-only JSONL event log** at `.handoff/events.jsonl`: every recorded
  handoff appends a `draft` event (`appendEvent` / `formatEvent` /
  `parseEvent`); `readEventLog` / `parseEventLog` skip malformed or truncated
  lines instead of failing, so a crash mid-write never breaks reads.
- **Atomic marker**: `writeMarker` serializes the `HandoffMarker` to a temp
  file and renames it over `.handoff/last.json`, so a reader never observes a
  partially written marker and no temp files are left behind.
- `recordHandoff(fs, cwd, note, marker)` appends the draft event and advances
  the marker in one call — safe to re-run: events only accumulate and the
  marker write is atomic.
- Idempotent coverage: because the collector scopes git evidence to the
  marker's `headSha`, a second run reports only work committed since the
  first handoff (proven by fixture-repo tests).

## Send adapters (packages/core/src/send.ts)

- One `SendPort` seam with four adapters, all pure over injected ports:
  - `createClipboardSend` — writes the rendered note through a `ClipboardPort`.
  - `createFileSend` — writes `HANDOFF.md` (or any path) through the Fs port.
  - `createObsidianSend` — converts proof links to wikilinks
    (`[git:sha](#proof-git-sha)` → `[[git:sha|proof-git-sha]]` via
    `toObsidianWikilinks`) and writes into the vault.
  - `createWebhookSend` / `createMailtoSend` — POST through an `HttpPort`;
    non-2xx responses are errors, never silent.
- **Outbound allowlist**: webhook/mailto targets are checked with
  `isUrlAllowed` (normalized scheme/host/port, prefix entries allowed);
  non-allowlisted targets are skipped and reported, never sent.
- **`--dry-run` is the default**: `sendNote` renders the note but invokes no
  transport unless `dryRun: false` is passed explicitly. Every target reports
  `{ sent, dryRun, skipped? }`; one failing target never aborts the others.
- New ports: `ClipboardPort` (writeText) and `HttpPort` (post, non-2xx as
  data) join Exec/Fs/Git in `ports.ts`.

## Status

Step 9 of 15: send adapters implemented — clipboard, file write, Obsidian
wikilink export, and webhook/mailto behind one Send port, with an outbound
allowlist and dry-run as the default (169 tests passing, all transports
faked). The CLI `send` command wiring lands in step 11; the MCP server and
Obsidian wrapper follow in steps 12–13.