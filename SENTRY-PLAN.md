# Receipts

> A local-first handoff note generator where every line — what changed, what's blocked, what to pick up — carries a proof link that is re-verified against git, files, and test runs, and the whole note ends in a one-click post.

Task: HandoffNote: local-first handoff note for async teams: what changed, what is blocked, what to pick up, each line linked to proof and ending in one-click post; better than standup bots by keeping evidence local and ending in a send, later an Obsidian plugin #productivity #obsidian #web _(idea from Jarvis)_

## Why it is better than what exists
- agent-bridge exports HANDOFF.md but never checks that its claims are true; Receipts resolves every claim to git:sha / file:line / cmd:exit and fails the build on broken refs
- agent-memory-mcp needs three processes plus a policy pipeline before you get a handoff; Receipts is one command with zero services and a JSONL file
- hereforth searches imported chats but cannot tie a status line to a commit, a diff, or a failing test — Receipts makes evidence the primary data type
- standup bots post confident prose with no receipts; here every sentence is a clickable link that a later reader can re-verify or mark stale
- none of the existing tools end in a send: Receipts posts to clipboard, HANDOFF.md, Obsidian wikilinks, or an allowlisted webhook/mailto with dry-run as the default
- no existing tool is idempotent about coverage: Receipts writes a .handoff/last.json marker so the next note only covers new work instead of re-reporting the week

## Features
- Evidence-first data model: a Note is Sections of Claims, and every Claim carries one or more Proof refs (git:sha, file:line, cmd:exit, log:path#L12)
- Proof verifier that re-resolves each ref and classifies it verified | stale | broken, exiting non-zero on any broken ref so unproven claims can never ship silently
- Git evidence collector: commits since the last handoff marker, changed files, branch, dirty tree, and captured test/lint command results
- Three fixed sections — What changed / What's blocked / What to pick up — plus a Proof index appendix
- Blocker rules: a blocked line must name an owner, an unblock condition, and a proof, otherwise it is flagged UNPROVEN and verification fails
- Deterministic renderer with snapshot tests so the same repo state always produces byte-identical markdown
- Idempotent local store: append-only JSONL event log plus a last.json marker in .handoff/, atomic writes, safe to re-run
- Send adapters behind one port: clipboard, file write, Obsidian wikilink export, and webhook/mailto with an explicit outbound allowlist and --dry-run default
- Redaction pass that scrubs secret-looking strings from diffs and commit messages before rendering
- MCP stdio server exposing handoff.draft, handoff.verify, handoff.post so agents can produce and consume notes asynchronously
- Obsidian wrapper plugin: sidebar view of .handoff/*.md with 'Verify links' and 'Post now' commands, containing no domain logic
- Fully offline: no accounts, no API keys, no network unless you allowlist a destination

## Stack
TypeScript on Node 20 (ESM) with zero runtime dependencies — the core is pure functions over injected ports (Exec, Fs, Git, Clipboard, Http), tested with Vitest and snapshot tests; local store is append-only JSONL in .handoff/; CLI via node:util parseArgs; optional MCP stdio server; Obsidian plugin is a thin TypeScript wrapper around the same core package

## Becoming a plugin
Core lives in packages/core with no Node-only or DOM imports in the domain layer — all I/O arrives through injected ports (Exec, Fs, Git, Clipboard, Http) defined as interfaces. The CLI, the MCP server, and the Obsidian plugin are three thin adapters that construct those ports and call the same draft/verify/render/send functions. The plugin/ directory holds only manifest.json, main.ts, and a view: it reads .handoff/*.md through Obsidian's vault API (an Fs port implementation), renders with core, and registers 'Verify links' and 'Post now' commands. Because core never touches Obsidian globals, it can equally be wrapped as a VS Code extension, a CLI, or an MCP tool without modification.

## Steps
- [ ] 1. Scaffold the monorepo: npm init, tsconfig for ESM, packages/core + packages/cli + plugin dirs, Vitest wired to `npm test`, and one passing smoke test asserting the core barrel imports cleanly
- [ ] 2. Define the Claim / Proof / Section / Note types in packages/core/src/types.ts with hand-rolled validators (no zod) and unit tests covering accept, reject, and malformed-ref cases
- [ ] 3. Implement the Exec and Fs ports plus a git adapter (rev-parse, log, diff --name-only, status --porcelain) behind an injectable runner, tested against a fixture repo created in a tmp dir
- [ ] 4. Implement the proof resolver and verifier for git:sha, file:line, cmd:exit, and log:path#L12 refs, classifying each as verified | stale | broken, with tests asserting a broken ref fails verification
- [ ] 5. Implement the evidence collector that reads commits since the .handoff/last.json marker, changed files, and captured test command results into a draft Note object, with tests for first-run and incremental runs
- [ ] 6. Implement the deterministic renderer for the three sections plus the Proof index appendix, with snapshot tests and a check that every rendered line ends with its proof link
- [ ] 7. Implement blocker rules requiring owner, unblock condition, and proof on any blocked line, flagging violations as UNPROVEN and making them fail verification; add tests for both pass and fail paths
- [ ] 8. Implement the local store: append-only JSONL event log and last.json marker written atomically under .handoff/, with tests proving a second run reports only new work
- [ ] 9. Implement the send adapters behind one Send port — clipboard, file write to HANDOFF.md, Obsidian wikilink export, and webhook/mailto — with an outbound allowlist and --dry-run as the default; test each with a fake transport
- [ ] 10. Implement the redaction pass that scrubs secret-looking strings from diffs and commit messages before render, tested with a fixture containing an AWS key and a private key block
- [ ] 11. Build the CLI (draft | verify | render | send | watch) with --dry-run default, --json output, and correct exit codes; verify with `node packages/cli/dist/index.js draft --help` and a full test run
- [ ] 12. Add the MCP stdio server exposing handoff.draft, handoff.verify, and handoff.post over the same core functions, with a test that drives a request/response round trip over stdio
- [ ] 13. Build the Obsidian plugin wrapper in plugin/ (manifest.json, main.ts, sidebar view) that only constructs Fs/Clipboard ports and calls core, plus a build script and a manifest validity check
- [ ] 14. Write the end-to-end golden path test on a fixture repo: draft → verify → render → send, asserting the produced markdown content, the proof index, and exit codes for both the clean and broken-ref cases
- [ ] 15. Write the README with install, the four commands, a fixture demo, the privacy/allowlist model, and a 'Turning it into a plugin' section documenting the core boundary, port injection, and the Obsidian wrapper steps; verify the file is complete and free of TODOs
