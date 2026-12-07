/**
 * Evidence collector: turns repo state into a draft Note.
 *
 * Reads the `.handoff/last.json` marker (when present) to find the previous
 * handoff point, collects git evidence since that marker, runs the configured
 * test commands, and assembles a deterministic draft Note in which every
 * claim carries proof refs (`git:<sha>`, `cmd:<exit>:<command>`).
 *
 * Pure logic over injected ports (Fs, Git, Exec) — no Node imports.
 */
import type { ExecPort, FsPort, GitPort } from "./ports.js";
import type { Claim, Note, ProofRef, Section } from "./types.js";

// ---------------------------------------------------------------------------
// Blocker entries
// ---------------------------------------------------------------------------

/**
 * A blocker entry supplied to the collector: what is blocked, who owns it,
 * what would unblock it, and the proof refs backing the claim.
 *
 * Owner, unblock, and at least one proof are required by the blocker rules;
 * entries missing any of them are flagged UNPROVEN and fail verification.
 */
export interface BlockedEntry {
  /** Stable id for the entry (unique within a note). */
  id: string;
  /** The blocked line's text. */
  text: string;
  /** Who owns unblocking this line. */
  owner?: string | undefined;
  /** What would unblock this line. */
  unblock?: string | undefined;
  /** Proof refs backing the claim; at least one is required. */
  proofs?: readonly ProofRef[] | undefined;
}

// ---------------------------------------------------------------------------
// Marker (last.json)
// ---------------------------------------------------------------------------

/** The directory holding the local handoff store. */
export const HANDOFF_DIR = ".handoff";

/** Path of the last-handoff marker relative to the repo root. */
export const MARKER_PATH = `${HANDOFF_DIR}/last.json`;

/** The `.handoff/last.json` marker: where the previous handoff stopped. */
export interface HandoffMarker {
  /** Schema version of the marker document. */
  version: 1;
  /** Full sha of HEAD at the time of the last handoff. */
  headSha: string;
  /** ISO-8601 timestamp of the last handoff. */
  recordedAt: string;
}

/** Parse and validate marker JSON; returns null when malformed. */
export function parseMarker(content: string): HandoffMarker | null {
  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (m.version !== 1) return null;
  if (typeof m.headSha !== "string" || !/^[0-9a-f]{7,40}$/i.test(m.headSha)) return null;
  if (typeof m.recordedAt !== "string" || m.recordedAt.length === 0) return null;
  return { version: 1, headSha: m.headSha.toLowerCase(), recordedAt: m.recordedAt };
}

/** Serialize a marker to its canonical JSON form. */
export function formatMarker(marker: HandoffMarker): string {
  return JSON.stringify(marker, null, 2) + "\n";
}

// ---------------------------------------------------------------------------
// Collector options
// ---------------------------------------------------------------------------

/** A test command to capture and run during collection. */
export interface TestCommand {
  /** Program to run, e.g. "npm". */
  program: string;
  /** Arguments, e.g. ["test"]. */
  args: string[];
  /** Human-readable form used in the cmd proof ref, e.g. "npm test". */
  label: string;
}

/** Ports the collector needs: fs for the marker, git for evidence, exec for tests. */
export interface CollectorPorts {
  fs: FsPort;
  git: GitPort;
  exec: ExecPort;
}

/** Options for `collectEvidence`. */
export interface CollectOptions {
  /** Working directory of the repo. */
  cwd: string;
  /** ISO-8601 timestamp for the note; injected for determinism. */
  generatedAt: string;
  /** Test commands to run and capture as cmd proof refs. */
  testCommands?: readonly TestCommand[];
  /**
   * When true, test commands are not executed and no cmd proof refs are
   * emitted (useful for offline or fast drafts).
   */
  skipTests?: boolean;
  /**
   * Override the marker lookup. When omitted, `.handoff/last.json` is read
   * from the repo; when it is absent the run is a first run.
   */
  marker?: HandoffMarker | null;
  /**
   * Blocker entries for the "What's blocked" section. Entries missing an
   * owner, an unblock condition, or a proof are flagged UNPROVEN (see
   * `applyBlockerRules` in blocked.ts).
   */
  blocked?: readonly BlockedEntry[];
}

/** The collector result: a draft note plus the marker for the next run. */
export interface CollectResult {
  /** The drafted note (validates against `validateNote`). */
  note: Note;
  /** The marker the next run should write to record this handoff. */
  marker: HandoffMarker;
  /** Whether this run had no previous marker (first run). */
  firstRun: boolean;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Build a claim id from its parts. Deterministic and collision-free for the
 * inputs the collector produces (shas and command labels are unique).
 */
export function claimId(kind: string, key: string): string {
  return `${kind}:${key}`;
}

/** Render a test command as its canonical proof-ref string form. */
export function testCommandRefString(cmd: TestCommand): string {
  return cmd.label;
}

/**
 * Build the "What changed" claims from collected commits and changed files.
 *
 * Each commit becomes a claim proven by `git:<sha>`; each changed file that
 * is not already covered by a commit claim gets its own claim proven by
 * `file:<path>:1`.
 */
export function buildChangedClaims(
  commits: readonly { shortSha: string; subject: string }[],
  changedFiles: readonly string[],
): Claim[] {
  const claims: Claim[] = [];
  for (const commit of commits) {
    claims.push({
      id: claimId("commit", commit.shortSha),
      text: commit.subject,
      proofs: [{ kind: "git", sha: commit.shortSha } as ProofRef],
    });
  }
  for (const file of changedFiles) {
    claims.push({
      id: claimId("file", file),
      text: `changed ${file}`,
      proofs: [{ kind: "file", path: file, line: 1 } as ProofRef],
    });
  }
  return claims;
}

/**
 * Build the "What's blocked" claims from blocker entries.
 *
 * Each entry becomes a blocked claim. Entries missing an owner, an unblock
 * condition, or any proof are flagged `status: "unproven"` here so the
 * renderer marks them; the blocker rules in `applyBlockerRules` (step 7)
 * enforce the same requirement and fail verification on violations.
 */
export function buildBlockedClaims(
  entries: readonly BlockedEntry[] = [],
): Claim[] {
  return entries.map((entry) => {
    const owner = isPresent(entry.owner) ? entry.owner : undefined;
    const unblock = isPresent(entry.unblock) ? entry.unblock : undefined;
    const proofs = entry.proofs ?? [];
    const complete = owner !== undefined && unblock !== undefined && proofs.length > 0;
    return {
      id: claimId("blocked", entry.id),
      text: entry.text,
      proofs: [...proofs],
      status: complete ? undefined : ("unproven" as const),
      owner,
      unblock,
    };
  });
}

/** True when a string is present and not blank after trimming. */
function isPresent(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Build the "What to pick up" claims from captured test results: a failing
 * command is a pickup item proven by `cmd:<exit>:<command>`.
 */
export function buildPickupClaims(
  results: readonly { exit: number; label: string }[],
): Claim[] {
  return results
    .filter((r) => r.exit !== 0)
    .map((r) => ({
      id: claimId("pickup", r.label),
      text: `failing check: \`${r.label}\` exits with ${r.exit}`,
      proofs: [{ kind: "cmd", exit: r.exit, command: r.label } as ProofRef],
    }));
}

/**
 * Build the Proof index appendix: one claim per unique proof ref across the
 * note, proven by the ref itself (self-referential appendix entries are the
 * canonical form; the renderer in step 6 turns them into the index).
 */
export function buildProofIndexClaims(sections: readonly Section[]): Claim[] {
  const seen = new Map<string, ProofRef>();
  for (const section of sections) {
    for (const claim of section.claims) {
      for (const ref of claim.proofs) {
        const key = JSON.stringify(ref);
        if (!seen.has(key)) seen.set(key, ref);
      }
    }
  }
  return [...seen.entries()].map(([key, ref]) => ({
    id: claimId("proof", key),
    text: formatRefForIndex(ref),
    proofs: [ref],
  }));
}

/** Human-readable index line for a proof ref. */
function formatRefForIndex(ref: ProofRef): string {
  switch (ref.kind) {
    case "git":
      return `commit ${ref.sha}`;
    case "file":
      return `file ${ref.path}`;
    case "cmd":
      return `command \`${ref.command}\` (exit ${ref.exit})`;
    case "log":
      return `log ${ref.path}#L${ref.line}`;
  }
}

// ---------------------------------------------------------------------------
// Collector
// ---------------------------------------------------------------------------

/** Read the marker from `.handoff/last.json`, or null on first run / bad JSON. */
export async function readMarker(fs: FsPort, cwd: string): Promise<HandoffMarker | null> {
  const path = `${cwd}/${MARKER_PATH}`;
  if (!(await fs.exists(path))) return null;
  try {
    const content = await fs.readFile(path);
    return parseMarker(content);
  } catch {
    return null;
  }
}

/**
 * Collect evidence and draft a Note.
 *
 * - Reads the previous marker (unless overridden) to scope git evidence.
 * - Runs the configured test commands (unless skipped) and captures their
 *   exit codes as cmd proof refs.
 * - Assembles the three fixed sections plus the Proof index appendix.
 *
 * The result is deterministic for the same repo state, marker, timestamp,
 * and command results.
 */
export async function collectEvidence(
  ports: CollectorPorts,
  options: CollectOptions,
): Promise<CollectResult> {
  const { cwd, generatedAt, testCommands = [], skipTests = false } = options;

  // 1. Previous handoff point.
  const marker = options.marker !== undefined ? options.marker : await readMarker(ports.fs, cwd);
  const firstRun = marker === null;

  // 2. Git evidence since the marker.
  // 2. Git evidence since the marker.
  const evidence = await ports.git.collect(
    marker ? { cwd, since: marker.headSha } : { cwd },
  );

  // 3. Captured test results.
  const results: { exit: number; label: string }[] = [];
  const cmdProofs: ProofRef[] = [];
  if (!skipTests) {
    for (const cmd of testCommands) {
      const result = await ports.exec.run(cmd.program, cmd.args, { cwd });
      results.push({ exit: result.exit, label: cmd.label });
      cmdProofs.push({ kind: "cmd", exit: result.exit, command: cmd.label });
    }
  }

  // 4. Sections.
  const changedClaims = buildChangedClaims(evidence.commits, evidence.changedFiles);
  const blockedClaims = buildBlockedClaims(options.blocked ?? []);
  const pickupClaims = buildPickupClaims(results);

  // Test results double as changed-section evidence: a passing run proves
  // the tree is green, a failing run is picked up below.
  const changed: Section = {
    id: "changed",
    title: "What changed",
    claims: changedClaims,
  };
  const blocked: Section = { id: "blocked", title: "What's blocked", claims: blockedClaims };
  const pickup: Section = { id: "pickup", title: "What to pick up", claims: pickupClaims };

  // Proof index: every unique ref used above, plus the captured cmd refs.
  const indexSource: Section[] = [changed, blocked, pickup];
  const indexClaims = buildProofIndexClaims(indexSource);
  // Append cmd refs that only appear as captured results (e.g. passing runs).
  const indexed = new Set(indexClaims.map((c) => JSON.stringify(c.proofs[0])));
  for (const ref of cmdProofs) {
    const key = JSON.stringify(ref);
    if (!indexed.has(key)) {
      indexClaims.push({
        id: claimId("proof", key),
        text: formatRefForIndex(ref),
        proofs: [ref],
      });
      indexed.add(key);
    }
  }
  const proofIndex: Section = { id: "proof-index", title: "Proof index", claims: indexClaims };

  const note: Note = {
    version: 1,
    generatedAt,
    branch: evidence.branch,
    sections: [changed, blocked, pickup, proofIndex],
  };

  const nextMarker: HandoffMarker = {
    version: 1,
    headSha: evidence.headSha,
    recordedAt: generatedAt,
  };

  return { note, marker: nextMarker, firstRun };
}